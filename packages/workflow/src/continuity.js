import { createHash, randomUUID } from "node:crypto"
import { access, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { analysisQuery, analysisReport, measurementReport, readFacts, subjectTravel } from "./clip-analysis.js"
import { setAsideRecord, withLock } from "./lock.js"
import { speechCheck } from "./speech-check.js"
import { parseShotAnswer, storyShot } from "./storyboard.js"

// The continuity supervisor of a video made shot by shot, as a film set's script supervisor works:
// every take that lands (workflow_video) is checked in the background while work goes on, against
// the plan's continuity bible: its subjects as approved takes showed them (shape, colour,
// markings, with a reference frame each), the direction they travel, the look (time of day, light),
// and how each shot ends. Measurements come first: the gateway's clip analysis when the take is its
// job (subjects tracked, camera motion, candidate view jumps, text read; src/clip-analysis.js), and
// the direction of travel;
// the vision model then sees only the take's frame sheet and the bible's reference frames, and is
// asked for the breaks it can name with a time. What it finds goes to the session that made the
// take, as a note on its next message (takeNotes), and on the take's card in /screens; a final
// compose waits for these checks and does not pass an open major finding or an unreviewed take
// unless the agent says which it accepts and why (composeGate). Nothing here blocks a take.

const ROOT = (workspace) => path.join(workspace, ".nurel", "continuity")
const PLAN = "project"
// Checks running in this process, by shot id: compose waits for them.
const running = new Map()

// A plan's bible file: the plan's name made safe for a file name.
function bibleFile(workspace, plan) {
  const name = String(plan || PLAN)
  return path.join(ROOT(workspace), `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "plan"}-${createHash("sha256").update(name).digest("hex").slice(0, 8)}.json`)
}

/** A plan's bible: { plan, subjects, direction, look, takes, findings }, empty while it has none (or one that cannot be read). */
export async function readBible(workspace, plan) {
  const read = (await readJSON(bibleFile(workspace, plan)))?.value
  return read?.version === 1 ? read : emptyBible(plan)
}

const emptyBible = (plan) => ({ version: 1, plan: String(plan || PLAN), subjects: [], direction: null, look: null, takes: {}, findings: [] })

/** Every plan's bible in the project. */
export async function readBibles(workspace) {
  const names = await readdir(ROOT(workspace)).catch(() => [])
  return (await Promise.all(names.filter((name) => name.endsWith(".json") && name !== "notes.json")
    .map(async (name) => (await readJSON(path.join(ROOT(workspace), name)))?.value))).filter((bible) => bible?.version === 1)
}

// change(bible) under the plan's lock, written whole through a temporary file. A bible that cannot be
// read is set aside, kept, and starts again; session (the take's) is told so.
async function updateBible(workspace, plan, change, session) {
  const file = bibleFile(workspace, plan)
  await mkdir(path.dirname(file), { recursive: true })
  return withLock(file, async () => {
    const read = await readJSON(file)
    if (read?.damaged) {
      const kept = await setAside(workspace, file)
      await note(workspace, session, `[Continuity] The continuity bible of ${String(plan || PLAN)} could not be read (${read.damaged})${kept ? `; it is kept as ${kept}` : ""}. `
        + "It starts again from this take: the checks of earlier takes are no longer in it.")
    }
    const bible = read?.value?.version === 1 ? read.value : emptyBible(plan)
    const next = change(bible) ?? bible
    await writeWhole(file, `${JSON.stringify(next, null, 2)}\n`)
    return next
  }, { timeoutMs: 30000, operation: "continuity bible" })
}

// A JSON file of the continuity folder: { value }, { damaged: why } when it cannot be read or parsed
// (cut short, as notes.json written in place once could be), or undefined when there is none.
function readJSON(file) {
  return readFile(file, "utf8").then(JSON.parse).then((value) => ({ value }), (error) => error.code === "ENOENT" ? undefined : { damaged: error.message })
}

// Replaces a file of the continuity folder in one rename, so a crash never leaves it cut short.
async function writeWhole(file, text) {
  const temporary = `${file}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`
  await writeFile(temporary, text, { mode: 0o600 })
  await rename(temporary, file)
}

// A damaged file goes into the continuity folder's damaged folder, its bytes kept; resolves where,
// relative to the workspace, or undefined when it could not be moved (it is then replaced).
const setAside = (workspace, file) => setAsideRecord(file, path.join(ROOT(workspace), "damaged"), { root: workspace, note: () => "" })

/**
 * Starts the check of one take in the background and returns at once: shot is its record (id,
 * file, frames, sheetTimes, motionTable, plan, prompt), session the session that made it, reader
 * a vision reader (src/app-shot.js visionReader) or undefined, analyze(query) the gateway's clip
 * analysis of the take's job (src/clip-analysis.js analyseJob) or undefined. Resolves nothing; a
 * check that fails is noted as unreviewed.
 */
export function superviseTake({ workspace, shot, session, reader, supervisor, frames, analyze }) {
  const job = checkTake({ workspace, shot, session, reader, supervisor, frames, analyze }).catch(async (error) => {
    await updateBible(workspace, shot.plan?.plan, (bible) => { bible.takes[shot.id] = { ...bible.takes[shot.id], checked: "unreviewed", why: error.message.slice(0, 300) } }).catch(() => {})
  }).finally(() => running.delete(shot.id))
  running.set(shot.id, job)
  return job
}

/** Waits for every check running in this process (tests, before they remove a project). */
export function settledAll() {
  return Promise.all([...running.values()])
}

/** Waits for the checks still running for shots (ids), at most waitMs. */
export async function settled(ids, waitMs = 180000, signal) {
  signal?.throwIfAborted()
  const jobs = ids.map((id) => running.get(id)).filter(Boolean)
  if (!jobs.length) return
  const stopped = Promise.withResolvers()
  const timer = setTimeout(stopped.resolve, waitMs).unref()
  signal?.addEventListener("abort", stopped.resolve, { once: true })
  await Promise.race([Promise.all(jobs), stopped.promise]).finally(() => {
    clearTimeout(timer)
    signal?.removeEventListener("abort", stopped.resolve)
  })
  signal?.throwIfAborted()
}

// Keep older projects' findings and takes available for review without letting
// an unreviewed or disputed take dictate the appearance of its replacement.
function referenceBible(bible) {
  const disputed = new Set(bible.findings.filter((item) => item.status === "open" && (item.severity === "major" || item.kind === "identity")).map((item) => item.shot))
  const trusted = (id) => !id || !disputed.has(id) && (!bible.takes[id] || bible.takes[id].checked === "checked")
  return { ...bible, subjects: bible.subjects.filter((item) => trusted(item.ref?.shot)),
    direction: trusted(bible.direction?.from) ? bible.direction : null }
}

async function checkTake({ workspace, shot, session, reader, supervisor, frames, analyze }) {
  const plan = shot.plan?.plan
  // Retain the identity even after the gallery prunes a take's frames.
  const hashes = [shot.sha256, shot.mp4Sha256].filter(Boolean)
  await updateBible(workspace, plan, (bible) => {
    bible.takes[shot.id] = { number: shot.plan?.number ?? null, file: shot.file ?? null, at: shot.at, checked: "pending", ...hashes.length ? { hashes } : {} }
  }, session)
  const bible = referenceBible(await readBible(workspace, plan))
  // The clip analysis first (seconds): facts it observed or inferred, unknown ones saying nothing.
  const analysed = analyze ? await analyze(analysisQuery({ shot, bible })).catch(() => undefined) : undefined
  const facts = analysed ? readFacts(analysed) : undefined
  const motionFacts = facts?.some((fact) => ["observed", "inferred"].includes(fact.state) && fact.value != null
    && ["camera_motion", "scene_discontinuity", "track_lost"].includes(fact.predicate))
  const analysis = !analyze ? "local" : motionFacts ? "received" : "unavailable"
  const report = facts ? analysisReport({ shot, facts }) : { findings: [], jumps: [], lines: [] }
  const moving = facts ? subjectTravel(analysed) : undefined
  // The direction of travel: the plan's first subject's, against the background, when the analysis
  // tracked it one way only; else what NurelCode's own motion table says of the take as a whole.
  const lead = moving && bible.subjects.length ? moving[bible.subjects[0].name] ?? [] : []
  const direction = lead.length === 1 ? (lead[0].side === "right" ? "left to right" : "right to left") : moving && Object.values(moving).some((moves) => moves.length) ? undefined : travel(shot.motionTable)
  const measured = [...(bible.direction && direction && bible.direction.text !== direction
    ? [{ severity: "major", at: null, kind: "direction", what: `Its subject travels ${direction}; this plan's shots so far travel ${bible.direction.text} (measured).` }] : []), ...report.findings]
  if (report.lines.length) shot = { ...shot, analysis: report.lines }
  if (!reader) {
    // Speech heard without a quoted line is known from the sound alone (src/speech-check.js).
    measured.push(...await speechCheck({ shot, facts }).catch(() => []))
    await updateBible(workspace, plan, (next) => {
      next.takes[shot.id] = { ...next.takes[shot.id], analysis, checked: "unreviewed", why: "nothing that reads images is set up or loaded" }
      next.findings.push(...measured.map((finding) => ({ id: findingID(), shot: shot.id, number: shot.plan?.number ?? null, status: "open", ...finding })))
    })
    await note(workspace, session, `[Continuity] ${label(shot)} was not reviewed: nothing that reads images is set up or loaded, so its subjects, physics and continuity are unchecked.${measured.length ? ` Measured: ${measured.map((finding) => finding.what).join(" ")}` : ""} Do not call the film done on it; say so to the user.`)
    return
  }
  // The references: the shot's cast as its storyboard drew them (src/storyboard.js), else the subjects
  // as earlier takes showed them. Only pictures still there: the gallery prunes old shots, and one
  // gone would make the vision model refuse the whole review.
  const story = await storyShot(workspace, plan, shot.plan?.number).catch(() => undefined)
  const there = async (items) => (await Promise.all(items.map((item) => access(path.join(workspace, item.file)).then(() => item, () => undefined)))).filter(Boolean)
  const stills = story ? await there(story.cast.filter((member) => member.still).map((member) => ({ name: member.name, look: member.look, file: member.still }))) : []
  const references = (stills.length ? stills : await there(bible.subjects.filter((subject) => subject.ref?.frame)
    .map((subject) => ({ name: subject.name, look: subject.look, file: path.join(".nurel", "screenshots", subject.ref.frame) })))).slice(0, 3)
  // A shot's pictures: its time-stamped sheet first when it has one, then its full frames.
  const names = shot.frames.map((frame) => frame.name ?? frame)
  const sheet = shot.sheetTimes ? names[0] : undefined
  const full = sheet ? names[1] : names[0]
  const framesOnly = names.slice(0, shot.times?.length || names.length)
  const samples = sheet ? names.slice(0, 2) : framesOnly.length <= 4 ? framesOnly
    : [0, 1, 2, 3].map((i) => framesOnly[Math.round(i * (framesOnly.length - 1) / 3)])
  // A rough motion guide is separate from the take's full frame and cast references.
  const join = sheet && names[shot.joinPicture - 1]
  if (join) samples.push(join)
  const guide = sheet && shot.previs && names[shot.previs.picture - 1]
  if (guide) samples.push(guide)
  const pictures = [...samples.map((name) => path.join(".nurel", "screenshots", name)), ...references.map((item) => item.file)]
  const question = supervisorQuestion({ shot, bible, references, direction, samples: samples.length, join, guide, full: Boolean(sheet && full), story, stills })
  // Turning around and travelling backwards are decided rather than left to judgement (see
  // headingCheck); such a finding stands whatever the supervisor settles, like the measured ones.
  // Who speaks is decided the same way, from the speech heard and the faces seen (src/speech-check.js).
  // What the shot's beat needs seen is asked of its frames, yes or no, and stands like the decided ones.
  const [answer, facing, speaking, needed] = await Promise.all([reader.ask(question, pictures).then((text) => ({ text }), (error) => ({ error })),
    frames ? headingCheck({ shot, bible, reader, frames, travel: moving, jumps: report.jumps, length: Number(measurementReport(analysed)?.input?.duration_s) || undefined }).catch(() => []) : [],
    facts ? speechCheck({ shot, facts, reader, frames }).catch(() => []) : [],
    story && sheet ? mustSeeCheck({ shot, story, reader, sheet: path.join(".nurel", "screenshots", sheet) }).catch(() => []) : []])
  const looked = usable(parseAnswer(answer.text))
  if (!looked) {
    // The review itself failed: what was decided still counts, and the take stays unreviewed.
    const why = answer.error ? `${reader.model} did not answer the review (${answer.error.message.slice(0, 200)})` : `${reader.model} returned no usable review`
    const decided = [...measured, ...facing, ...speaking, ...needed]
    const updated = await updateBible(workspace, plan, (next) => {
      next.takes[shot.id] = { ...next.takes[shot.id], analysis, checked: "unreviewed", why }
      next.findings.push(...decided.map((finding) => ({ id: findingID(), shot: shot.id, number: shot.plan?.number ?? null, status: "open", ...finding })))
    })
    const mine = updated.findings.filter((finding) => finding.shot === shot.id)
    await note(workspace, session, `[Continuity] ${label(shot)} was not reviewed: ${why}. Its subjects, physics and continuity are unchecked.${mine.length ? ` Found anyway: ${mine.map((finding) => `${finding.id}${finding.at !== null && finding.at !== undefined ? ` at ${finding.at} s` : ""}: ${finding.what}`).join(" · ")}` : ""} Do not call the film done on it; say so to the user.`)
    return
  }
  // The supervisor (a stronger model that cannot see) weighs what the vision model found against the
  // bible, the plan and the measured motion, and may ask it about up to two moments, shown the frames
  // there, before it settles the findings. Without one, or when it answers nothing, the vision
  // model's findings stand.
  const settledAnswer = supervisor ? await supervise({ workspace, shot, bible, direction, looked, reader, supervisor, frames }).catch(() => undefined) : undefined
  const parsed = settledAnswer ?? looked
  // The models' own backwards or turning-around findings give way to the decided ones, and to a take
  // that asked for it.
  const asked = askedFor(shot)
  const lateral = facing.some((item) => item.kind === "direction")
  const found = [...measured, ...facing, ...speaking, ...needed, ...parsed.findings.filter((finding) => !((lateral || asked.reverse) && /backward|revers/i.test(finding.what))
    && !((lateral || asked.turn) && /turns? (a)?round|u-?turn/i.test(finding.what)))]
  const updated = await updateBible(workspace, plan, (next) => {
    next.takes[shot.id] = { ...next.takes[shot.id], analysis, checked: "checked", ...(parsed.ends ? { ends: parsed.ends } : {}), by: settledAnswer ? `${reader.model}, judged by ${supervisor.model}` : reader.model,
      ...(settledAnswer ? { judge: supervisor.model } : {}),
      ...(parsed.asked?.length ? { asked: parsed.asked } : {}) }
    next.findings.push(...found.map((finding) => ({ id: findingID(), shot: shot.id, number: shot.plan?.number ?? null, status: "open", ...finding })))
    if (found.some((finding) => finding.severity === "major" || finding.kind === "identity")) return
    const trusted = referenceBible(next)
    if (!trusted.direction && direction) next.direction = { text: direction, from: shot.id }
    if (!next.look && parsed.look) next.look = parsed.look
    // Subjects seen first here join the bible, with this take's frame as their reference.
    for (const subject of parsed.subjects) {
      const index = next.subjects.findIndex((item) => item.name.toLowerCase() === subject.name.toLowerCase())
      if (index >= 0 && trusted.subjects.includes(next.subjects[index])) continue
      const item = { name: subject.name, look: subject.look, ref: { shot: shot.id, frame: full ?? names[0] } }
      if (index < 0) next.subjects.push(item)
      else next.subjects[index] = item
    }
  })
  const mine = updated.findings.filter((finding) => finding.shot === shot.id)
  const major = mine.filter((finding) => finding.severity === "major")
  await note(workspace, session, mine.length
    ? `[Continuity] ${label(shot)}: ${major.length} major, ${mine.length - major.length} minor. ${mine.slice(0, 6).map((finding) => `${finding.id}${finding.at !== null && finding.at !== undefined ? ` at ${finding.at} s` : ""} (${finding.kind}, ${finding.severity}): ${finding.what}`).join(" · ")}${major.length ? " Make the take again or plan around it; a final compose will not pass an open major finding until resolved in /screens." : ""}`
    : `[Continuity] ${label(shot)}: no breaks found against the plan's bible.`)
}

// The stretches where the subject moves most across the picture, one each way at most: its
// midpoint and the side it moves to. Only sustained travel counts, a stretch whose neighbour moves
// the same way too; a lone half-second is as likely a morph or a second subject as travel.
export function movingStretches(motionTable) {
  const rows = (motionTable ?? "").split("\n").map((line) => {
    const match = /^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?) s:.*something moves (?:up and |down and )?(left|right)\b.*?(\d+)%\/s/.exec(line)
    return match ? { at: Math.round((Number(match[1]) + Number(match[2])) / 2 * 100) / 100, side: match[3], speed: Number(match[4]) } : undefined
  })
  const sustained = rows.filter((row, index) => row && row.speed >= 8 && [rows[index - 1], rows[index + 1]].some((next) => next?.side === row.side))
  return ["left", "right"].map((side) => sustained.filter((row) => row.side === side).toSorted((a, b) => b.speed - a.speed)[0]).filter(Boolean)
}

// Where to look at which way the subjects face: the sustained stretches of travel, and moments
// spread over the take (from its known length, else the motion table's, else the sheet's times), six at most.
export function headingTimes(shot, stretches = movingStretches(shot.motionTable), known = undefined) {
  const ends = [...(shot.motionTable ?? "").matchAll(/^\d+(?:\.\d+)?-(\d+(?:\.\d+)?) s:/gm)].map((match) => Number(match[1]))
  const length = known > 0 ? known : ends.length ? Math.max(...ends) : undefined
  const spread = length ? [0.1, 0.3, 0.5, 0.7, 0.9].map((share) => Math.round(length * share * 4) / 4)
    : (shot.sheetTimes ?? []).filter((_, index, all) => all.length <= 5 || index % Math.ceil(all.length / 5) === 0)
  const times = []
  for (const time of [...stretches.map((stretch) => stretch.at), ...spread]) {
    if (times.length < 6 && !times.some((taken) => Math.abs(taken - time) < 0.4)) times.push(time)
  }
  return times.toSorted((a, b) => a - b)
}

// Which way each subject's front points at each moment ({ [subject]: [{ at, front }] }), read
// from one frame at a time: the vision model describes each end of the subject before it names the
// front, which it gets right far more often than when asked for the front outright.
async function headings({ shot, bible, reader, frames, times }) {
  const subjects = bible.subjects.length ? bible.subjects.slice(0, 3).map((subject) => subject.name) : ["the main moving subject"]
  const files = await frames(times)
  if (files.length !== times.length) return {}
  const answers = await Promise.all(files.map((file) => reader.ask(`Look at ${subjects.length > 1 ? `each of these in the picture: ${subjects.join(", ")}` : subjects[0]}. For ${subjects.length > 1 ? "each" : "it"}, briefly identify the features at each end, such as face and back, head and tail, or distinct markings. Then end with one line per subject: "FRONT <subject>: <left|right|toward|away|not seen>, VIEW: <front|rear|side|unclear>". FRONT is the direction it faces. VIEW is the end visible to the camera, including angled views. Use side for a clear profile. For symmetric, obscured or absent subjects use not seen and unclear. Nothing else.`, [file], undefined, undefined, { brief: true }).catch(() => "")))
  return Object.fromEntries(subjects.map((subject) => [subject, times.map((at, index) => {
    const lines = String(answers[index]).split("\n").filter((line) => /^[\s*_#>-]*FRONT\b/.test(line))
    const line = lines.find((item) => item.split(":")[0].replace(/^.*?FRONT\s*/, "").replace(/[*_]/g, "").trim().toLowerCase() === subject.replace(/[*_]/g, "").toLowerCase())
      ?? (subjects.length === 1 ? lines.at(-1) : undefined)
    const front = /:\s*\**\s*(left|right|toward|away|not seen)/i.exec(line ?? "")?.[1]?.toLowerCase()
    const view = /\bVIEW:\s*\**\s*(front|rear|side|unclear)\b/i.exec(line ?? "")?.[1]?.toLowerCase()
    // Older or shorter answers may only have a heading. Preserve lateral
    // direction separately from the end visible in a three-quarter view.
    const end = view === "front" ? "toward" : view === "rear" ? "away" : view ?? front
    return { at, front, end }
  }).filter((read) => read.front && read.front !== "not seen")]))
}

// Direction problems decided from measurement and the subjects' fronts rather than left to
// judgement. Travel comes per subject from the clip analysis when there is one (travel: its box
// against the background, src/clip-analysis.js subjectTravel), else from NurelCode's own motion
// table for the take as a whole. Findings ([]: none, or nothing to look at):
// - travels backwards: it keeps moving one way across the picture while its front points the other
//   (major);
// - turns around: its front flips side and its measured travel reverses the same way (major); a
//   front that flips with no travel to confirm it is a minor finding, as one read wrong would be;
// - neither is read across a candidate view jump (jumps, in seconds): a front that flips across
//   one is the view jumping across the line, said as such.
// Whether the take was asked to show a subject reversing, or turning around: then it is the plan,
// not a break.
export function askedFor(shot) {
  const asked = `${shot?.prompt ?? ""} ${shot?.plan?.camera ?? ""} ${shot?.plan?.ends_on ?? ""}`
    .replace(/\b(?:no|never|not|without|avoid)\s+(?:an?\s+)?(?:revers\w*|backwards?|u-?turns?|turn\w* (?:a)?round|orbits?|cuts?)\b/gi, "")
  return { reverse: /\b(revers(e|es|ed|ing)|backs? (up|in|out|into|away)|backing|backwards|rear[- ]first)\b/i.test(asked),
    viewChange: /\b(?:orbit(?:s|ing)?|cut(?:s)? to|reverse angle|shot[- ]reverse[- ]shot)\b/i.test(asked),
    turn: /\b(u-?turn|turn(?:s|ing)? (a)?round|three-point turn|swings? round|spins? round|doubles? back|heads? back)\b/i.test(asked) }
}

export async function headingCheck({ shot, bible, reader, frames, travel, jumps = [], length }) {
  const asked = askedFor(shot)
  const own = movingStretches(shot.motionTable)
  const bySubject = travel && Object.keys(travel).length ? travel : undefined
  const stretches = bySubject ? Object.values(bySubject).flat() : own
  const times = headingTimes(shot, stretches, length)
  if (!times.length) return []
  const read = await headings({ shot, bible, reader, frames, times })
  const near = (time) => jumps.some((jump) => Math.abs(jump - time) < 0.5)
  const between = (a, b) => jumps.find((jump) => jump > Math.min(a, b) && jump < Math.max(a, b))
  const name = (subject) => subject.replace(/^the /, "")
  const findings = []
  if (!asked.turn && !asked.viewChange)
    findings.push(...await depthTransitions({ shot, bible, reader, frames, read, times, jumps }))
  for (const [subject, seen] of Object.entries(read)) {
    const sideways = seen.filter((item) => item.front === "left" || item.front === "right")
    const flips = sideways.slice(1).map((item, index) => ({ before: sideways[index], after: item })).filter((pair) => pair.before.front !== pair.after.front)
    if (!flips.length) continue
    const fronts = sideways.map((item) => `${item.front} at ${item.at} s`).join(", ")
    const jump = flips.map((pair) => between(pair.before.at, pair.after.at)).find((time) => time !== undefined)
    const moves = bySubject?.[subject] ?? []
    const first = flips[0]
    const confirmed = moves.find((stretch) => stretch.side === first.before.front && stretch.at <= first.after.at) && moves.find((stretch) => stretch.side === first.after.front && stretch.at >= first.before.at)
    if (jump !== undefined) findings.push({ severity: "minor", at: jump, kind: "camera", what: `The view seems to jump across the line at ${jump} s: on screen the ${name(subject)} then faces the other way (front ${fronts}, seen; the jump is a candidate the clip analysis measured).` })
    else if (asked.turn) continue
    else if (confirmed && flips.length === 1) findings.push({ severity: "major", at: first.after.at, kind: "direction", what: `The ${name(subject)} turns around within the take: its front points ${fronts} (seen frame by frame), and it travels ${first.before.front} then ${first.after.front} across the picture (measured).` })
    else findings.push({ severity: "minor", at: first.after.at, kind: "direction", what: `The ${name(subject)} may turn around: its front reads ${fronts} (seen frame by frame), not confirmed by its measured travel; a front misread from one frame looks the same.` })
  }
  // Backwards: per subject with the analysis's travel; else, from the take's own motion, only when
  // every subject seen side-on there faces against it.
  const checks = bySubject ? Object.entries(bySubject).flatMap(([subject, moves]) => moves.map((stretch) => ({ stretch, subjects: [subject] }))) : own.map((stretch) => ({ stretch, subjects: Object.keys(read) }))
  for (const { stretch, subjects } of checks) {
    if (near(stretch.at) || asked.reverse) continue
    const fronts = subjects.map((subject) => read[subject]?.find((item) => item.at === stretch.at)?.front).filter((front) => front === "left" || front === "right")
    if (fronts.length && fronts.every((front) => front !== stretch.side)) {
      const who = bySubject ? `The ${name(subjects[0])}` : "The subject"
      findings.push({ severity: "major", at: stretch.at, kind: "direction", what: `${who} travels backwards: it moves ${stretch.side} across the picture (${stretch.speed}%/s against the background, measured) while its front points ${fronts[0]} (seen).` })
    }
  }
  return findings
}

// Perspective can change legitimately during a pass. Inspect the first suspect
// interval more closely, sharing three extra frames across the cast. An unseen
// transition is a review question, never a measurement of world-space physics.
async function depthTransitions({ shot, bible, reader, frames, read, times, jumps }) {
  const pairs = Object.entries(read).flatMap(([subject, seen]) => seen.slice(1).flatMap((after, index) => {
    const before = seen[index]
    if (!["toward", "away"].includes(before.end) || !["toward", "away"].includes(after.end) || before.end === after.end) return []
    return [{ subject, before, after, gap: times[times.indexOf(before.at) + 1] !== after.at,
      cut: jumps.find((time) => time > before.at && time <= after.at) }]
  }))
  const first = pairs.find((pair) => !pair.gap && pair.cut === undefined)
  const extra = first ? [1, 2, 3].map((i) => Number((first.before.at + (first.after.at - first.before.at) * i / 4).toFixed(2))) : []
  const close = first ? await headings({ shot, bible, reader, frames, times: extra }).catch(() => ({})) : {}
  return pairs.flatMap(({ subject, before, after, gap, cut }) => {
    const front = `${subject} faces ${before.end} at ${before.at} s and ${after.end} at ${after.at} s`
    if (cut !== undefined) return [{ severity: "minor", at: cut, kind: "camera", what: `Possible cut at ${cut} s where ${front}. Check the edit.` }]
    const middle = !gap && first?.before.at === before.at ? close[subject] ?? [] : []
    if (middle.some((item) => item.end === "side" || item.end === "left" || item.end === "right")) return []
    if (middle.length !== 3 || middle.some((item) => item.end === "unclear")) return [{ severity: "minor", at: after.at, kind: "tracking",
      what: `Transition unverified. ${front}. Check visibility and identity across the gap.` }]
    const sequence = [before, ...middle, after]
    const index = sequence.findIndex((item) => item.end !== before.end)
    const start = sequence[index - 1].at
    const end = sequence[index].at
    return [{ severity: "major", at: end, kind: "tracking",
      what: `Review ${start}–${end} s. ${subject} changes from facing ${before.end} to ${after.end} with no side view sampled. Check for a continuous pass, camera change or identity swap before accepting.` }]
  })
}

// What a shot's storyboard says must be seen for its beat to read (story.shot.must_see), asked of the
// take's frame sheet one line each: each not answered yes is a finding of kind story.
async function mustSeeCheck({ shot, story, reader, sheet }) {
  const asked = story.shot.must_see
  const answer = await reader.ask([`This is a sheet of one video's frames in reading order, each stamped with its time in seconds: shot ${story.shot.number} of a film, whose beat is "${story.shot.beat}".`,
    "Answer only these lines, each starting as shown, then yes or no, then a few words on what you see and when:", ...asked.map((item, index) => `SEE ${index + 1}: ${item}?`)].join("\n"), [sheet], undefined, undefined, { brief: true })
  // Only a yes shows it: no or not visible is a major finding; an unanswered line a minor one.
  return parseShotAnswer(answer, { must_see: asked }, []).see.filter((item) => item.ok !== "yes")
    .map((item) => item.ok === "unanswered" ? { severity: "minor", at: null, kind: "story", what: `The vision model did not say whether it shows what shot ${story.shot.number}'s beat needs: ${item.item}.` }
      : { severity: "major", at: null, kind: "story", what: `It does not show what shot ${story.shot.number}'s beat needs: ${item.item}${item.note ? ` (seen: ${item.note})` : ""}.` })
}

// The supervisor's round: it sees the vision model's findings and what NurelCode measured, may ask
// the vision model about up to two moments (frames(times) gives their pictures, inside the project),
// and answers with the findings and the bible's line as the vision model would. Undefined when it
// gives no usable answer.
async function supervise({ workspace, shot, bible, direction, looked, reader, supervisor, frames }) {
  const brief = [`You supervise the continuity of a film made shot by shot. You cannot see it: a vision model (${reader.model}) looked at this take's frames, and NurelCode measured its motion.`,
    `The plan's bible: subjects: ${bible.subjects.map((subject) => `${subject.name}: ${subject.look}`).join("; ") || "none yet"}. Direction of travel: ${bible.direction?.text ?? "not set yet"}. Look: ${bible.look ?? "not set yet"}.`,
    `Earlier shots end on: ${Object.values(bible.takes).filter((take) => take.ends).slice(-4).map((take) => `${take.number ? `shot ${take.number}` : take.file}: ${take.ends}`).join("; ") || "none yet"}.`,
    "Treat the requested outcome as the acceptance criteria. A suggested camera move or direction absent from the request is not a requirement. Distinguish subject scale from camera motion using stable background landmarks. If the background lacks evidence, report uncertainty rather than inferring a camera move from the subject alone. Check identity, color, artifacts and physical continuity independently.",
    `This take (${label(shot)}) was asked for as: "${String(shot.prompt ?? "").slice(0, shot.joinPicture ? 8400 : 1200)}".${shot.plan?.camera ? ` Planned camera: ${shot.plan.camera}.${shot.plan.ends_on ? ` It should end on: ${shot.plan.ends_on}.` : ""}` : ""}`,
    shot.motionTable ? `Motion NurelCode measured ("something" is what moves against the background):\n${shot.motionTable}\nThe subject measured here travels ${direction ?? "no clear way"}.` : "",
    shot.previs ? "The reader compared the take with a motion guide. The motion table describes approximate movement of textured regions. A below-threshold camera reading or movement elsewhere in the frame cannot by itself establish a broken camera move or a missed subject pause. Seek visual evidence at the relevant times." : "",
    shot.analysis ? `The clip analysis measured (models' raw output, unconfirmed):\n${shot.analysis.join("\n")}` : "",
    `The vision model's findings: ${looked.findings.length ? looked.findings.map((finding) => JSON.stringify(finding)).join(" ") : "none"}. Its notes for the bible: ${JSON.stringify({ subjects: looked.subjects, look: looked.look, ends: looked.ends })}.`].filter(Boolean).join("\n")
  const format = "Answer with every break you are sure of, each on its own line as JSON: {\"severity\":\"major\"|\"minor\",\"at\":seconds or null,\"kind\":\"identity\"|\"direction\"|\"physics\"|\"camera\"|\"tracking\"|\"light\"|\"text\"|\"other\",\"what\":\"one sentence\"}; drop a finding of the vision model that the measurements or its answers show wrong. Major: a subject that is not the one in the bible or changes, appears or vanishes; one that travels backwards (moving against the way its front faces) or turns around when the take does not ask for it, or goes against the plan; impossible physics; a camera contradicting an explicit requirement or visibly breaking continuity (cite the constraint or visible break, never assume an unspecified camera is locked); losing the subject. Then one last line {\"subjects\":[{\"name\",\"look\"}],\"look\":\"...\",\"ends\":\"...\"} for the bible. No other text."
  const first = await supervisor.ask(`${brief}\nIf a moment matters and is unclear (which way a subject's front faces where the measurements say it moves; whether a subject is the same one), ask the vision model first: one line {\"ask\":\"question\",\"at\":[up to 3 times in seconds]} per question, at most 2, and nothing else. Otherwise answer now.\n${format}`)
  const asks = String(first).split("\n").map((line) => { try { return JSON.parse(/\{.*\}/.exec(line)?.[0] ?? "") } catch { return undefined } })
    .filter((item) => typeof item?.ask === "string" && Array.isArray(item.at) && item.at.length).slice(0, 2)
  if (!asks.length || !frames) return usable(parseAnswer(first))
  const asked = []
  for (const ask of asks) {
    const times = ask.at.map(Number).filter((time) => Number.isFinite(time) && time >= 0).slice(0, 3)
    const files = await frames(times).catch(() => [])
    if (!files.length) continue
    const answer = await reader.ask(`These are frames of one video at ${times.join(", ")} seconds, in that order. Answer plainly and briefly: ${ask.ask.slice(0, 500)}`, files, undefined, undefined, { brief: true }).catch((error) => `(no answer: ${error.message})`)
    asked.push({ q: ask.ask.slice(0, 300), at: times, a: String(answer).slice(0, 600) })
  }
  const last = await supervisor.ask(`${brief}\nYou asked the vision model, shown those frames:\n${asked.map((item) => `Q (at ${item.at.join(", ")} s): ${item.q}\nA: ${item.a}`).join("\n")}\n${format}`)
  const parsed = usable(parseAnswer(last))
  return parsed && { ...parsed, asked }
}

// A supervisor's answer that says something: findings or its line for the bible.
function usable(parsed) {
  return parsed.findings.length || parsed.subjects.length || parsed.ends ? parsed : undefined
}

// The direction a take's subject travels, from the motion NurelCode measured: the side most of its
// stretches move to, when one clearly wins.
export function travel(motionTable) {
  const moves = (motionTable ?? "").split("\n").map((line) => /something moves (?:up and |down and )?(left|right)\b.*?(\d+)%\/s/.exec(line)).filter(Boolean)
  const weight = moves.reduce((sum, match) => sum + (match[1] === "right" ? 1 : -1) * Number(match[2]), 0)
  const total = moves.reduce((sum, match) => sum + Number(match[2]), 0)
  if (moves.length < 2 || Math.abs(weight) < total * 0.5) return undefined
  return weight > 0 ? "left to right" : "right to left"
}

function supervisorQuestion({ shot, bible, references, direction, samples, join, guide, full, story, stills = [] }) {
  const subjects = story?.cast.length ? story.cast.map((member) => `${member.name}: ${member.look}`).join("; ")
    : bible.subjects.length ? bible.subjects.map((subject) => `${subject.name}: ${subject.look}`).join("; ") : "none yet: this is the first take checked"
  return ["You are the continuity supervisor of a film made shot by shot. Judge this take against the plan so far; do not describe it at length.",
    (shot.sheetTimes ? `Picture 1 is a sheet of this take's frames, in reading order, each stamped with its time in seconds${full ? "; picture 2 is a full frame of it" : ""}.`
      : `The first ${samples} image(s) show samples in time order. Do not guess exact timestamps.`)
      + (references.length ? ` The last ${references.length} picture${references.length === 1 ? " is the reference" : "s are references"} of ${stills.length ? "the film's cast, as its storyboard drew them" : "the plan's subjects, from earlier approved takes"}: ${references.map((subject) => subject.name).join(", ")}, in that order. Each of them that appears in this take must look as it does in its reference.` : ""),
    join ? `Picture ${samples - Number(Boolean(guide))} shows the three frames before and after each join, one row per join. Check identity, count, movement, contact and camera across each boundary. Flag visible jumps and repeated or missing actions at their times. Measurements: ${shot.cuts?.join(" ").slice(0, 2000)}` : "",
    shot.soundTable ? `Check sound changes against motion and joins using these measurements: ${String(shot.soundTable).slice(0, 1200)}` : "",
    guide ? `Picture ${samples} is the rough motion guide (${shot.previs.seconds.toFixed(3)} s). Compare corresponding cells with picture 1 (${shot.previs.outputSeconds.toFixed(3)} s) for subject position, holds, changes of scale and camera movement. Allow differences in appearance. Identify visible discrepancies by time. A small movement can fall below the camera threshold. Check fixed landmarks across frames.` : "",
    story ? `In the story, this shot is: "${story.shot.beat}".` : "",
    `The plan's continuity bible: subjects: ${subjects}. Direction of travel: ${bible.direction?.text ?? "not set yet"}. Look: ${bible.look ?? "not set yet"}.`,
    `This take (${label(shot)}) was asked for as: "${String(shot.prompt ?? "").slice(0, shot.joinPicture ? 8400 : 1200)}".${shot.plan?.camera ? ` Planned camera: ${shot.plan.camera}.${shot.plan.ends_on ? ` It should end on: ${shot.plan.ends_on}.` : ""}` : ""}`,
    shot.motionTable ? `Motion NurelCode measured (approximate; "something" is what moves against the background):\n${shot.motionTable}\nThe subject measured here travels ${direction ?? "no clear way"}.` : "",
    shot.analysis ? `The clip analysis measured (models' raw output; a possible view jump or a lost subject is for you to confirm or rule out at that time):\n${shot.analysis.join("\n")}` : "",
    "Do not infer camera motion solely from a changing foreground subject. Check stationary background features and flag uncertainty where evidence is missing. Judge required motion against the requested outcome. Follow each subject through occlusion. Check shape, support, contact, inertia and whether effects follow their causes. Distinguish intended cuts, camera changes and stylized motion from unexplained jumps. Describe missing evidence and uncertainty. Never infer exact forces or speed from pixels alone.",
    "Report every break, each on its own line as JSON: {\"severity\":\"major\"|\"minor\",\"at\":seconds or null,\"kind\":\"identity\"|\"direction\"|\"physics\"|\"camera\"|\"tracking\"|\"light\"|\"text\"|\"other\",\"what\":\"one sentence\"}.",
    "Major: a subject that is not the one in the bible (shape, body, colour, markings, number), that changes into something else, appears from nowhere or vanishes; one that travels backwards (opposite to where its nose or face points) or turns around when the take does not ask for it, or goes against the plan's direction; physics that cannot happen; a camera contradicting an explicit requirement or visibly breaking continuity (cite the constraint or visible break, never assume an unspecified camera is locked); losing the subject the shot follows. Minor: smaller drift (a colour shade, background details, soft or garbled small text).",
    "Then one last line as JSON: {\"subjects\":[{\"name\":\"short name\",\"look\":\"shape, colour, markings that identify it\"}],\"look\":\"time of day and light\",\"ends\":\"what the last frame shows\"} for the bible. No other text."].filter(Boolean).join("\n")
}

/**
 * The supervisor's answer as { findings, subjects, look, ends }: its JSON lines, the rest ignored. A
 * model may wrap them in a code fence, or answer one JSON block over several lines (an array of
 * findings, or an object holding findings and the bible's fields): read that way too.
 */
export function parseAnswer(text) {
  const out = { findings: [], subjects: [], look: undefined, ends: undefined }
  const values = []
  for (const block of [...String(text ?? "").matchAll(/```(?:json)?\s*\n?([\s\S]*?)```/g)].map((match) => match[1])) {
    const whole = (() => { try { return JSON.parse(block) } catch { return undefined } })()
    if (Array.isArray(whole)) values.push(...whole)
    else if (whole && typeof whole === "object") values.push(...(Array.isArray(whole.findings) ? whole.findings : []), whole)
  }
  if (!values.length) {
    for (const line of String(text ?? "").split("\n")) {
      const json = /\{.*\}/.exec(line)?.[0]
      if (json) values.push((() => { try { return JSON.parse(json) } catch { return undefined } })())
    }
  }
  for (const value of values) {
    if (!value || typeof value !== "object") continue
    if (typeof value.what === "string" && ["major", "minor"].includes(value.severity))
      out.findings.push({ severity: value.severity, at: Number.isFinite(Number(value.at)) && value.at !== null ? Math.round(Number(value.at) * 100) / 100 : null,
        kind: typeof value.kind === "string" ? value.kind.slice(0, 20) : "other", what: value.what.slice(0, 400) })
    if (Array.isArray(value.subjects)) out.subjects = value.subjects.filter((item) => typeof item?.name === "string" && item.name.trim() && typeof item?.look === "string" && item.look.trim()).slice(0, 6)
      .map((item) => ({ name: item.name.slice(0, 60), look: item.look.slice(0, 300) }))
    if (typeof value.look === "string") out.look = value.look.slice(0, 300)
    if (typeof value.ends === "string" && value.ends.trim()) out.ends = value.ends.slice(0, 300)
  }
  return out
}

function label(shot) {
  return `${shot.plan?.number ? `shot ${shot.plan.number}` : "the take"} (${shot.file ?? shot.id}, screens: ${shot.id})`
}

function findingID() {
  return `F-${randomUUID().slice(0, 6)}`
}

// Notes for a session, kept until its next message takes them (takeNotes).
async function note(workspace, session, text) {
  if (!session) return
  const file = path.join(ROOT(workspace), "notes.json")
  await mkdir(path.dirname(file), { recursive: true })
  await withLock(file, async () => {
    const notes = await readNotes(workspace, file, session)
    notes[session] = [...notes[session] ?? [], text].slice(-12)
    await writeWhole(file, JSON.stringify(notes))
  }, { timeoutMs: 30000, operation: "continuity notes" })
}

/** The notes waiting for a session, taken (each is said once). */
export async function takeNotes(workspace, session) {
  const file = path.join(ROOT(workspace), "notes.json")
  return withLock(file, async () => {
    const notes = await readNotes(workspace, file, session)
    const mine = notes[session] ?? []
    if (!mine.length) return []
    delete notes[session]
    await writeWhole(file, JSON.stringify(notes))
    return mine
  }, { timeoutMs: 30000, operation: "continuity notes" }).catch(() => [])
}

// Every session's notes (the caller holds their lock). A file that cannot be read is set aside, kept,
// and session is told that notes waiting for it may be lost.
async function readNotes(workspace, file, session) {
  const read = await readJSON(file)
  if (!read || read.value && typeof read.value === "object" && !Array.isArray(read.value)) return { ...read?.value }
  const kept = await setAside(workspace, file)
  return { [session]: [`[Continuity] The continuity notes could not be read (${read.damaged ?? "they are not notes"})${kept ? `; the file is kept as ${kept}` : ""}: notes waiting for this session may be lost.`] }
}

/**
 * Whether the takes (shot ids) may go into a final video: waits for their checks still running, then
 * the open major findings and unreviewed takes among them that accept (["F-…" or "unreviewed:<shot>",
 * with a reason]) does not cover. Accepted ones are recorded with their reason. Resolves { blocked:
 * [lines], accepted: [lines] }.
 */
export async function composeGate(workspace, ids, accept = []) {
  await settled(ids)
  const reasons = new Map(accept.filter((item) => typeof item?.id === "string" && typeof item?.reason === "string" && item.reason.trim()).map((item) => [item.id, item.reason.trim().slice(0, 300)]))
  const blocked = []
  const accepted = []
  for (const bible of await readBibles(workspace)) {
    const open = bible.findings.filter((finding) => ids.includes(finding.shot) && finding.status === "open" && finding.severity === "major")
    const unreviewed = ids.filter((id) => bible.takes[id] && bible.takes[id].checked !== "checked")
    const take = [...open.map((finding) => [finding.id, `${finding.id} (${finding.kind}${finding.number ? `, shot ${finding.number}` : ""}${finding.at !== null && finding.at !== undefined ? ` at ${finding.at} s` : ""}): ${finding.what}`]),
      ...unreviewed.map((id) => [`unreviewed:${id}`, `unreviewed:${id} (${bible.takes[id].file ?? id}): not reviewed, ${bible.takes[id].why ?? "the review has not finished"}`])]
    for (const [id, line] of take) (reasons.has(id) ? accepted : blocked).push(reasons.has(id) ? `${line} [accepted: ${reasons.get(id)}]` : line)
    if (take.some(([id]) => reasons.has(id))) await updateBible(workspace, bible.plan, (next) => {
      for (const finding of next.findings) if (reasons.has(finding.id) && finding.status === "open") Object.assign(finding, { status: "accepted", reason: reasons.get(finding.id) })
    })
  }
  return { blocked, accepted }
}

/** Sets a finding's status from the gallery: accepted (with a reason) or dismissed (the supervisor was wrong). */
export async function setFinding(workspace, id, status, reason) {
  if (!["accepted", "dismissed", "open"].includes(status)) throw new Error("A finding is accepted, dismissed or open")
  for (const bible of await readBibles(workspace)) {
    if (!bible.findings.some((finding) => finding.id === id)) continue
    await updateBible(workspace, bible.plan, (next) => {
      for (const finding of next.findings) if (finding.id === id) Object.assign(finding, { status, ...(reason ? { reason: String(reason).slice(0, 300) } : {}), by: "you" })
    })
    return
  }
  throw new Error(`There is no finding ${id}`)
}

// A process can exit mid-review. Keep incomplete evidence visible and allow
// a fresh check after the worker has had time to finish in another process.
function reviewState(id, take) {
  if (take.checked === "pending" && !running.has(id) && Date.now() - take.at > 600000) {
    return { checked: "unreviewed", why: "Review interrupted or timed out. Check this clip again." }
  }
  return { checked: take.checked, ...(take.why ? { why: take.why } : {}) }
}

/** Each take's continuity, by shot id, for the gallery. */
export async function continuityByShot(workspace, { hashes = false } = {}) {
  const byShot = new Map()
  for (const bible of await readBibles(workspace)) for (const [id, take] of Object.entries(bible.takes))
    byShot.set(id, { plan: bible.plan, ...(hashes ? { hashes: take.hashes } : {}), ...reviewState(id, take), ...(take.analysis ? { analysis: take.analysis } : {}), ...(take.by ? { by: take.by } : {}), ...(take.judge ? { judge: take.judge } : {}),
      findings: bible.findings.filter((finding) => finding.shot === id) })
  return byShot
}

// Reconcile a positive visual review with independent continuity findings.
// A renamed copy is still the same take. A replacement at the same path is not.
export async function videoReviewHolds(workspace) {
  const holds = new Map()
  const bibles = await readBibles(workspace)
  const checked = new Set(bibles.flatMap((bible) => Object.values(bible.takes ?? {}).flatMap((take) => take?.checked === "checked" ? take.hashes ?? [] : [])))
  for (const bible of bibles) {
    if (!Array.isArray(bible.findings) || !bible.takes) continue
    const major = Map.groupBy(bible.findings.filter((item) => item?.status === "open" && item.severity === "major"), (item) => item.shot)
    for (const [id, take] of Object.entries(bible.takes)) {
      const open = major.get(id)
      const status = take && reviewState(id, take).checked
      if (!open && status !== "pending" && status !== "unreviewed") continue
      const items = open?.slice(0, 3)
      const evidence = items?.map((item) => `${Number.isFinite(item.at) ? item.at + " s " : ""}${JSON.stringify(item.what)}`).join(" / ").slice(0, 600)
      const reason = items ? `open continuity findings ${items.map((item) => item.id).join(", ")} in /screens. Review evidence: ${evidence}` : status === "pending" ? "continuity review pending" : "visual review incomplete. Run workflow_video_check again"
      const hashes = Array.isArray(take?.hashes) ? take.hashes : await import("./screenshots.js").then((module) => module.videoShotHashes(workspace, id))
      for (const hash of hashes) {
        if (!open && status === "unreviewed" && checked.has(hash)) continue
        const previous = holds.get(hash)
        holds.set(hash, { reason: open || status === "pending" && !previous?.findings.length ? reason : previous?.reason ?? reason, ids: [...previous?.ids ?? [], id],
          findings: [...previous?.findings ?? [], ...open ?? []] })
      }
    }
  }
  return holds
}

// The coder can fix the source while it still owns the worktree. Judge only
// changed deliverables with recorded evidence, even when copied or renamed.
// A replacement for a disputed take gets a fresh review, never a generation.
export async function checkVideoCandidate(workspace, task, paths, check) {
  const { fileHash } = await import("./video-use.js")
  const { listShots } = await import("./screenshots.js")
  const shots = (await listShots(workspace)).filter((shot) => shot.kind === "video")
  const own = shots.filter((shot) => shot.task?.id === task.id)
  const files = []
  for (const file of paths) {
    const hash = await fileHash(path.join(task.worktree, file)).catch((error) => {
      if (error.code !== "ENOENT") throw error
    })
    if (hash) files.push({ file, hash })
  }
  const matches = (shot, hash) => shot.sha256 === hash || shot.mp4Sha256 === hash
  const ids = shots.filter((shot) => files.some((entry) => matches(shot, entry.hash))).map((shot) => shot.id)
  await settled(ids, Math.max(0, Math.min(30000, (task.deadlineAt ?? Infinity) - Date.now())))
  const holds = await videoReviewHolds(workspace)
  const problems = []
  for (const { file, hash } of files) {
    if (holds.has(hash)) {
      problems.push(`${file}: ${holds.get(hash).reason}`)
      continue
    }
    if (!check || own.some((shot) => matches(shot, hash))) continue
    const prior = own.find((shot) => shot.file === file && holds.get(shot.sha256)?.findings.length)
    if (!prior) continue
    const result = await check({ file, intent: prior.prompt?.slice(0, 2000) || "Verify the repaired motion and continuity.", ...(prior.plan?.camera ? { shot: prior.plan } : {}) })
    if (result.sha256 !== hash) throw new Error(`The reviewed video changed during submission: ${file}`)
    if (result.status === "repair") problems.push(`${file}: ${result.findings.filter((finding) => finding.severity === "major").map((finding) => finding.what).join(", ")}`)
    if (result.status === "unreviewed") problems.push(`${file}: visual review incomplete`)
    if (result.status === "pending") problems.push(`${file}: continuity review pending`)
  }
  if (problems.length) throw new Error(`Video review requires attention before submission. ${problems.slice(0, 5).join("\n")}\nWait for pending checks. For a defect, repair the affected interval at its source, render only what changed, then verify the replacement with workflow_video_check when available and resubmit. Send uncertain findings to review. Do not repeat an unchanged submission.`)
}
