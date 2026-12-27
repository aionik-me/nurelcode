import { createHash, randomUUID } from "node:crypto"
import { mkdir, open, readFile, readdir, readlink, realpath, rename, stat, writeFile } from "node:fs/promises"
import { constants } from "node:fs"
import path from "node:path"
import { CONTROLS } from "./plugins/video-edit/limits.js"
import { withLock } from "./lock.js"
import { escapeRegExp } from "./escape-regexp.js"

// A film's storyboard, made before any video: the story, the look, the cast (each character, vehicle
// or prop that comes back, with one reference still), and each shot as a beat of the story with what
// its first and last frames show and what must be seen for the beat to read. Its stills are drawn
// first (src/plugins/video/storyboard.js), reviewed as a sequence, shown to the user, and only then
// animated: workflow_video starts a shot of the plan from its frames, and the continuity supervisor
// checks each take against the cast's stills and the shot's must-see list (src/continuity.js). Video
// models keep a character only as far as the picture they start from shows it, so the stills carry
// the film's identity and the review of the storyboard is where the story is checked.
//
// Kept in the project at .nurel/storyboards/<plan>.json, its stills beside it in .nurel/storyboards/<plan>/.

const ROOT = (workspace) => path.join(workspace, ".nurel", "storyboards")
export const LIMITS = Object.freeze({ cast: 8, shots: 40, mustSee: 6 })

// A plan's name made safe for a file name, the same plan always the same name.
function slug(plan) {
  const name = String(plan).trim()
  return `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "plan"}-${createHash("sha256").update(name).digest("hex").slice(0, 8)}`
}

/** Where a plan's stills go, relative to the project. */
export function stillsFolder(plan) {
  return path.join(".nurel", "storyboards", slug(plan))
}

const STILL_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"])
// The largest still the gallery serves.
export const STILL_BYTES = 25 * 1024 * 1024

// An image's type from its first bytes (PNG, JPEG or WebP), else undefined.
function imageType(head) {
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png"
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg"
  if (head.length >= 12 && head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") return "image/webp"
  return undefined
}

/**
 * A storyboard still the gallery shows, from its project-relative path (a board's cast still or
 * frame): { bytes, mime }, or an Error. Only a regular file of at most STILL_BYTES inside
 * .nurel/storyboards, where .nurel and that folder resolve inside the project themselves (no link
 * out of it at any step), whose bytes are a PNG, JPEG or WebP; its type is read from those bytes.
 */
export async function stillFile(workspace, relative) {
  if (typeof relative !== "string" || relative.length > 500 || path.isAbsolute(relative) || !STILL_EXTENSIONS.has(path.extname(relative).toLowerCase())) return new Error("Not a still")
  const inside = (parent, child) => child.startsWith(parent + path.sep)
  const project = await realpath(workspace).catch(() => undefined)
  const nurel = project ? await realpath(path.join(workspace, ".nurel")).catch(() => undefined) : undefined
  const root = nurel ? await realpath(ROOT(workspace)).catch(() => undefined) : undefined
  if (!root || !inside(project, nurel) || !inside(nurel, root)) return new Error("No storyboards folder in the project")
  const file = await realpath(path.join(workspace, relative)).catch(() => undefined)
  if (!file || !inside(root, file)) return new Error("No such still")
  // Opened without following a link, so a file swapped for one after the check is refused.
  // Not blocking (a named pipe is refused at once) and not following a final link.
  // No final link is followed, and on macOS no link anywhere on the path (O_NOFOLLOW_ANY, which already
  // covers the last part and refuses O_NOFOLLOW beside it): the path is resolved already.
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | (process.platform === "darwin" ? NOFOLLOW_ANY : constants.O_NOFOLLOW)).catch(() => undefined)
  if (!handle) return new Error("No such still")
  try {
    // Checked on the open file itself, so what is read is what was checked.
    const stats = await handle.stat()
    if (!stats.isFile() || stats.size > STILL_BYTES || stats.size < 12) return new Error("Not a still")
    // A folder on the way swapped for a link while it opened: the path, resolved again now, must still
    // be inside the storyboards and be the very file that was opened.
    // On Linux the kernel says where the open file really is.
    const opened = process.platform === "linux" ? await readlink(`/proc/self/fd/${handle.fd}`).catch(() => undefined) : file
    const again = await realpath(path.join(workspace, relative)).catch(() => undefined)
    const now = again && inside(root, again) ? await stat(again).catch(() => undefined) : undefined
    if (!opened || !inside(root, opened) || !now || now.dev !== stats.dev || now.ino !== stats.ino) return new Error("No such still")
    const bytes = await handle.readFile()
    const mime = imageType(bytes.subarray(0, 12))
    return mime && bytes.length <= STILL_BYTES ? { bytes, mime } : new Error("Not an image")
  } finally {
    await handle.close()
  }
}

/** A plan's storyboard, or undefined while it has none. */
export async function readStoryboard(workspace, plan) {
  if (typeof plan !== "string" || !plan.trim()) return undefined
  const text = await readFile(path.join(ROOT(workspace), `${slug(plan)}.json`), "utf8").catch(() => undefined)
  const read = (() => { try { return text && JSON.parse(text) } catch { return undefined } })()
  return read?.version === 1 ? read : undefined
}

// change(storyboard) under the plan's lock, written whole through a temporary file.
export async function updateStoryboard(workspace, plan, change) {
  return updateFile(path.join(ROOT(workspace), `${slug(plan)}.json`), () => readStoryboard(workspace, plan), change, "storyboard")
}

/**
 * Every plan's storyboard in the project, the latest updated first: each .nurel/storyboards/*.json
 * that is a storyboard (version 1, its plan, cast and shots) stored under its own plan's name. A
 * choices sidecar, a temporary file or anything else there is not one.
 */
export async function listStoryboards(workspace) {
  const names = (await readdir(ROOT(workspace)).catch(() => [])).filter((name) => name.endsWith(".json") && !name.endsWith(".choices.json"))
  const boards = await Promise.all(names.map(async (name) => {
    const board = parseJSON(await readFile(path.join(ROOT(workspace), name), "utf8").catch(() => undefined))
    const valid = board?.version === 1 && typeof board.plan === "string" && board.plan.trim() && Array.isArray(board.cast) && Array.isArray(board.shots)
      && board.shots.every((shot) => Number.isSafeInteger(shot?.number)) && new Set(board.shots.map((shot) => shot.number)).size === board.shots.length
    return valid && name === `${slug(board.plan)}.json` ? board : undefined
  }))
  return boards.filter(Boolean).toSorted((a, b) => (b.updated ?? 0) - (a.updated ?? 0))
}

/**
 * Which take was chosen for each shot of a plan: { version: 1, plan, shots: { [number]: { id, at, auto? } } },
 * at when it was chosen, auto when a final cut recorded it rather than the user (it marks no other take
 * rejected); no shots while none was. Kept beside the storyboard in
 * .nurel/storyboards/<plan>.choices.json, apart from the takes' records, which are written once.
 */
export async function readChoices(workspace, plan) {
  const read = typeof plan === "string" && plan.trim() ? parseJSON(await readFile(choicesFile(workspace, plan), "utf8").catch(() => undefined)) : undefined
  const shots = read?.version === 1 && read.plan === String(plan).trim() && read.shots && typeof read.shots === "object" ? read.shots : {}
  return { version: 1, plan: String(plan ?? "").trim(), shots: Object.fromEntries(Object.entries(shots).filter(([number, choice]) => /^[1-9]\d?$/.test(number) && TAKE.test(choice?.id ?? "") && Number.isFinite(choice.at)).map(([number, choice]) => [number, { id: choice.id, at: choice.at, ...(choice.auto === true ? { auto: true } : {}) }])) }
}

/**
 * Chooses take `id` (a video shot) for shot `number` of `plan`, replacing the shot's earlier choice:
 * only a take recorded as that plan's shot, not a compose test or cut. keep: an automatic record (auto),
 * and a choice already made of a take that still exists stays. shots: listShots' answer, when the caller
 * has it. Under the sidecar's lock, so two choices at once both stay. Resolves the choices.
 */
export async function chooseTake(workspace, plan, number, id, { keep = false, shots } = {}) {
  const name = typeof plan === "string" ? plan.trim() : ""
  if (!name || !Number.isSafeInteger(number) || number < 1 || number > 99 || !TAKE.test(String(id))) throw new Error("A choice names a plan, a shot number 1-99 and a take")
  const list = shots ?? await (await import("./screenshots.js")).listShots(workspace)
  const take = list.find((shot) => shot.id === id)
  if (!take || take.kind !== "video") throw new Error("There is no such take any more")
  if (typeof take.plan?.plan !== "string" || take.plan.plan.trim() !== name || take.plan.number !== number) throw new Error(`That take is not shot ${number} of "${name}"`)
  const { isTest } = await import("./gallery-model.js")
  if (isTest(take)) throw new Error("That video is a test cut, not a take of a shot")
  if (take.purpose) throw new Error(`That video is a ${take.purpose === "test" ? "test cut" : `${take.purpose} cut`}, not a take of a shot`)
  return updateFile(choicesFile(workspace, name), () => readChoices(workspace, name), (choices) => {
    const had = choices.shots?.[number]
    if (keep && had && list.some((shot) => shot.id === had.id)) return choices
    return { ...choices, shots: { ...choices.shots, [number]: { id, at: Date.now(), ...(keep ? { auto: true } : {}) } } }
  }, "storyboard choices")
}

/**
 * The takes a final cut used (video shot ids), each kept as its shot's choice when that shot has none
 * yet: a choice already made, by the user or an earlier cut, stays. Takes not recorded as a storyboard
 * shot, test cuts and gone takes are passed over. Never throws: resolves how many it kept.
 */
export async function chooseUsed(workspace, ids) {
  const { listShots } = await import("./screenshots.js")
  const list = await listShots(workspace).catch(() => [])
  const shots = new Map(list.map((shot) => [shot.id, shot]))
  let kept = 0
  for (const id of new Set(ids)) {
    const take = shots.get(id)
    const name = typeof take?.plan?.plan === "string" ? take.plan.plan.trim() : "", number = take?.plan?.number
    if (!name || !Number.isSafeInteger(number)) continue
    kept += await chooseTake(workspace, name, number, id, { keep: true, shots: list }).then((choices) => choices.shots?.[number]?.id === id ? 1 : 0, () => 0)
  }
  return kept
}

// macOS's O_NOFOLLOW_ANY (sys/fcntl.h): fail if any part of the path is a symbolic link.
const NOFOLLOW_ANY = 0x20000000

const TAKE = /^view-\d+-[0-9a-f]{8}$/

function choicesFile(workspace, plan) {
  return path.join(ROOT(workspace), `${slug(plan)}.choices.json`)
}

// change(what read() reads) under file's lock, written whole through a temporary file.
async function updateFile(file, read, change, operation) {
  await mkdir(path.dirname(file), { recursive: true })
  return withLock(file, async () => {
    const current = await read()
    const next = change(current) ?? current
    const temporary = `${file}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`
    await writeFile(temporary, `${JSON.stringify({ ...next, updated: Date.now() }, null, 2)}\n`, { mode: 0o600 })
    await rename(temporary, file)
    return next
  }, { timeoutMs: 30000, operation })
}

function parseJSON(text) {
  try {
    return text ? JSON.parse(text) : undefined
  } catch {
    return undefined
  }
}

/**
 * The storyboard written from what the agent planned (input: plan, story, style, cast, shots), checked
 * first. A still already drawn stays when what it shows did not change: a cast member's look, a shot's
 * frame text, cast and camera. Resolves the storyboard.
 */
export async function planStoryboard(workspace, input) {
  const planned = checkPlan(input)
  return updateStoryboard(workspace, planned.plan, (old) => {
    const cast = planned.cast.map((member) => {
      const was = old?.cast.find((item) => item.name.toLowerCase() === member.name.toLowerCase())
      return { ...member, ...(!member.still && was?.still && was.look === member.look ? { still: was.still, ...(was.drawn ? { drawn: was.drawn } : {}) } : {}) }
    })
    // A cast member's new still makes every frame showing it stale.
    const restill = new Set(cast.filter((member) => member.still !== old?.cast.find((item) => item.name.toLowerCase() === member.name.toLowerCase())?.still).map((member) => member.name.toLowerCase()))
    const shots = planned.shots.map((shot) => {
      const was = old?.shots.find((item) => item.number === shot.number)
      const same = was && old.style === planned.style && old.size === planned.size && was.layout === shot.layout && was.start === shot.start && was.end === shot.end && was.studio === shot.studio && was.camera === shot.camera && was.cast.join("|") === shot.cast.join("|")
        && !shot.cast.some((name) => restill.has(name.toLowerCase()))
      const frames = { ...same ? was.frames : {}, ...shot.frames }
      // Which kept frames were drawn here (a frame given in plan was not): a cast member drawn again redraws only those.
      const drawn = same && was.drawn ? Object.fromEntries(Object.entries(was.drawn).filter(([which]) => !shot.frames[which])) : {}
      const staged = was && stagingKey(was) === stagingKey(shot)
      const preview = staged && shot.motion && was.preview
      const stages = staged && shot.studio && was.stages
      return { ...shot, frames, ...(stages ? { stages } : {}), ...(preview ? { preview } : {}), ...(Object.keys(drawn).length ? { drawn } : {}),
        ...(same && was.review && !Object.keys(shot.frames).length && was.must_see.join("|") === shot.must_see.join("|") && shot.cast.every((name) => lookOf(old.cast, name) === lookOf(cast, name)) ? { review: was.review } : {}) }
    })
    return { version: 1, plan: planned.plan, story: planned.story, style: planned.style, ...(planned.size ? { size: planned.size } : {}), cast, shots, created: old?.created ?? Date.now() }
  })
}

// The motion approval covers staging. Drawing the final reference art later
// does not change when and where things move.
export function stagingKey(shot) {
  return JSON.stringify([shot.number, shot.beat, shot.cast, shot.layout, shot.start, shot.end, shot.camera, shot.seconds, shot.must_see, shot.motion, shot.studio])
}

// A cast member's look, as a review asked about it.
const lookOf = (cast, name) => cast.find((member) => member.name.toLowerCase() === name.toLowerCase())?.look

function checkPlan(input) {
  const text = (value, name, most) => {
    if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is missing`)
    if (value.length > most) throw new Error(`${name} is at most ${most} characters`)
    return value.trim()
  }
  const plan = text(input?.plan, "plan (the film's name, the same as every shot's shot.plan)", 80)
  if (!Array.isArray(input.cast) || input.cast.length > LIMITS.cast) throw new Error(`cast lists the characters, vehicles and props that come back, at most ${LIMITS.cast}`)
  if (!Array.isArray(input.shots) || !input.shots.length || input.shots.length > LIMITS.shots) throw new Error(`shots lists the film's shots in order, 1-${LIMITS.shots}`)
  const cast = input.cast.map((member, index) => ({ name: text(member?.name, `cast ${index + 1}'s name`, 60), look: text(member?.look, `${member?.name ?? `cast ${index + 1}`}'s look`, 600),
    ...(member?.still !== undefined ? { still: text(member.still, `${member.name}'s still`, 1000) } : {}) }))
  const names = new Map(cast.map((member) => [member.name.toLowerCase(), member.name]))
  if (names.size !== cast.length) throw new Error("Each cast member has its own name")
  const shots = input.shots.map((shot, index) => {
    const number = shot?.number ?? index + 1
    if (!Number.isSafeInteger(number) || number < 1 || number > 99) throw new Error(`shot ${index + 1}'s number is 1-99`)
    const who = Array.isArray(shot.cast) ? shot.cast.map((name) => {
      const found = names.get(String(name).toLowerCase())
      if (!found) throw new Error(`shot ${number} names ${name}, who is not in the cast; add them to cast with their look`)
      return found
    }) : []
    if (!Array.isArray(shot.must_see) || !shot.must_see.length || shot.must_see.length > LIMITS.mustSee)
      throw new Error(`shot ${number}'s must_see lists 1-${LIMITS.mustSee} things a viewer must see for its beat to read ("the black boat is ahead at the start", "she is ahead at the end")`)
    if (shot.seconds !== undefined && !(Number.isFinite(shot.seconds) && shot.seconds >= 1 && shot.seconds <= 20)) throw new Error(`shot ${number}'s seconds is 1-20`)
    const motion = shot.motion
    if (shot.studio !== undefined && motion !== undefined) throw new Error("Choose a Studio project or a motion guide for each shot")
    if (motion !== undefined) {
      if (!shot.seconds || !Array.isArray(motion?.beats) || !motion.beats.length || motion.beats.length > 12)
        throw new Error(`shot ${number} needs seconds and 1-12 timed beats for its motion guide`)
      if (motion.control !== undefined && !CONTROLS.includes(motion.control)) throw new Error(`shot ${number} needs layout or depth control`)
      if (motion.start_seconds !== undefined && (!(Number.isFinite(motion.start_seconds) && motion.start_seconds >= 0) || !Number.isInteger(shot.seconds)))
        throw new Error(`shot ${number} needs a nonnegative start_seconds and a whole number of seconds for a source range`)
    }
    return { number, beat: text(shot.beat, `shot ${number}'s beat`, 400), cast: who, start: text(shot.start, `shot ${number}'s start (what its first frame shows)`, 800),
      ...(shot.layout !== undefined ? { layout: text(shot.layout, "shot layout", 600) } : {}),
      ...(shot.end !== undefined ? { end: text(shot.end, `shot ${number}'s end`, 800) } : {}), camera: text(shot.camera, `shot ${number}'s camera`, 200),
      must_see: shot.must_see.map((item, at) => text(item, `shot ${number}'s must_see ${at + 1}`, 200)), ...(shot.seconds !== undefined ? { seconds: shot.seconds } : {}),
      ...(shot.studio !== undefined ? { studio: text(shot.studio, `shot ${number} Studio project`, 1000) } : {}),
      ...(motion ? { motion: {
        file: text(motion.file, `shot ${number}'s motion guide`, 1000),
        ...(motion.control ? { control: motion.control } : {}),
        ...(motion.scene !== undefined ? { scene: text(motion.scene, `shot ${number} scene file`, 1000) } : {}),
        ...(motion.start_seconds !== undefined ? { start_seconds: motion.start_seconds } : {}),
        beats: motion.beats.map((beat, i) => {
          if (!Number.isFinite(beat?.at) || beat.at < 0 || beat.at > shot.seconds || i && beat.at <= motion.beats[i - 1].at)
            throw new Error(`shot ${number}'s motion beats must advance in time from 0 to ${shot.seconds} seconds`)
          return { at: beat.at, action: text(beat.action, `shot ${number}'s motion beat ${i + 1}`, 200) }
        }),
      } } : {}),
      frames: { ...shot.start_frame !== undefined ? { start: text(shot.start_frame, `shot ${number}'s start_frame`, 1000) } : {}, ...shot.end_frame !== undefined ? { end: text(shot.end_frame, `shot ${number}'s end_frame`, 1000) } : {} } }
  })
  if (new Set(shots.map((shot) => shot.number)).size !== shots.length) throw new Error("Each shot has its own number")
  if (input.size !== undefined && !/^\d{2,4}x\d{2,4}$/.test(input.size)) throw new Error("size is WIDTHxHEIGHT in pixels, the video's (1280x720)")
  return { plan, story: text(input.story, "story (what happens, in a few sentences)", 2000), style: text(input.style, "style (the film's look: medium, palette, light)", 600), cast, shots, ...(input.size ? { size: input.size } : {}) }
}

/**
 * A shot of a plan's storyboard with its cast, for workflow_video and the continuity supervisor:
 * { board, shot, cast: [cast members in it] }, or undefined when the plan has no storyboard or no such shot.
 */
export async function storyShot(workspace, plan, number) {
  const board = await readStoryboard(workspace, plan)
  const shot = board?.shots.find((item) => item.number === number)
  if (!shot) return undefined
  return { board, shot, cast: board.cast.filter((member) => shot.cast.includes(member.name)) }
}

/** What a cast member's reference still is drawn from: the subject alone, whole, plain background. */
export function stillPrompt(board, member) {
  return `${board.style}. A clean reference picture of ${member.name}: ${member.look}. ${member.name} alone, whole and centred, seen three-quarters from the front, on a plain light grey background in soft even light, with nothing else in the picture.`
}

/**
 * What a shot's first (which "start") or last ("end") frame is drawn from. references: the cast
 * members whose stills go with it, in order. edit: the last frame is drawn as a change of the first.
 */
export function framePrompt(board, shot, which, { references = [], edit = false } = {}) {
  const cast = board.cast.filter((member) => shot.cast.includes(member.name))
  const layout = shot.layout ? ` ${shot.layout}.` : ""
  const keep = references.length ? ` Keep ${references.map((member, index) => `${member.name} exactly as in reference picture ${index + 1}`).join(", ")}.` : ""
  if (edit) return `The same picture, the same place, light and camera, and the same ${cast.map((member) => member.name).join(", ") || "subjects"}; change only this: ${shot.end}${layout}${keep}`
  const looks = cast.map((member) => `${member.name}: ${member.look}`).join(". ")
  return `${board.style}. The ${which === "start" ? "first" : "last"} frame of shot ${shot.number} of a film, a single cinematic still: ${which === "start" ? shot.start : shot.end}${layout}${looks ? ` ${looks}.` : ""} Camera: ${shot.camera}.${keep}`
}

/**
 * The features that identify a cast member, from its look ("short black bob, violet eyes; magenta suit"):
 * its comma- or semicolon-separated parts, five at most. Asked one by one, a vision model compares a
 * likeness far better than asked whether two pictures show the same one.
 */
export function features(look) {
  return String(look).split(/[;,]/).map((part) => part.trim()).filter(Boolean).slice(0, 5)
}

/**
 * The question for one shot's frames (its first, and its last when it has one): each must-see thing,
 * one line each. Its cast's likeness is asked feature by feature, each on its own (featureQuestion).
 */
export function shotQuestion(shot) {
  return [`Picture 1 is the first frame of shot ${shot.number} of a storyboard${shot.frames.end ? "; picture 2 is its last frame" : ""}.`, `The shot's beat in the story: "${shot.beat}".`,
    "Answer only these lines, each starting as shown, then yes or no, then a few words on what the frames show. Answer no unless it is plainly visible.",
    ...shot.must_see.map((item, index) => `SEE ${index + 1}: ${item}?`)].join("\n")
}

/**
 * One feature of one cast member, asked of a shot's frames and that member's reference still (the
 * last picture), on its own: asked several at once, a vision model passes features it would fail alone.
 */
export function featureQuestion(shot, member, feature) {
  return [`Picture 1 is the first frame of shot ${shot.number} of a storyboard${shot.frames.end ? "; picture 2 is its last frame" : ""}; the last picture is the reference picture of ${member.name}.`,
    `Find ${member.name} in the frames. Does ${member.name} there have this feature of the reference: ${feature}?`,
    "Answer one line: \"LOOK: yes\", \"LOOK: no\" or \"LOOK: not visible\" (not in the frames, or too small or dark to tell), then a few words on what the frames show."].join("\n")
}

/**
 * Whether a storyboard may go to video, and why not: frames showing its cast drawn from words alone,
 * without their stills, by an image model that takes no reference pictures. Such a storyboard is a
 * draft: its cast drifts from frame to frame, as films made from words do. undefined when it may.
 */
export function draftReason(board) {
  // A damaged board's odd values (a shot or drawn entry that is not an object) count as nothing drawn.
  const loose = (Array.isArray(board?.shots) ? board.shots : []).flatMap((shot) => Object.entries(shot?.drawn && typeof shot.drawn === "object" ? shot.drawn : {}).filter(([, drawn]) => drawn?.fromWords).map(([which]) => `shot ${shot.number} ${which === "start" ? "first" : "last"} frame`))
  return loose.length ? `${loose.join(", ")} ${loose.length > 1 ? "were" : "was"} drawn without every cast member's still (the image model takes no reference pictures, or fewer than the shot's cast), so the cast can change from frame to frame` : undefined
}

/**
 * A shot's answer as { see: [{ item, ok, note }], match: [{ name, ok, note }] }: a cast member matches
 * unless a feature is answered no (ok "no", the note naming what differs), and is absent when none was
 * seen. A line it left out is unanswered.
 */
export function parseShotAnswer(text, shot, references) {
  const lines = String(text ?? "").split("\n").map((line) => line.replace(/^[\s*_#>-]+/, "").replace(/\*\*/g, ""))
  const answer = (pattern) => {
    // The answer right after the label; a model that repeats the question answers after its "?". The
    // first line with the label that answers counts: one that only repeats the question does not.
    const read = (line) => {
      const rest = line.slice(pattern.exec(line)[0].length)
      return /^\s*(yes|no|absent|not visible)\b[\s,.:;–—-]*(.*)$/i.exec(rest) ?? /\?\s*(yes|no|absent|not visible)\b[\s,.:;–—-]*(.*)$/i.exec(rest)
    }
    const match = lines.filter((item) => pattern.test(item)).map(read).find(Boolean)
    if (!match) return { ok: "unanswered", note: "" }
    // A "no" that says it cannot be told (too small, too dark) is not seen, not a mismatch.
    const unseen = match[1].toLowerCase() === "not visible" || (match[1].toLowerCase() === "no" && /\b(too (small|dark|distant|far|blurr?y)|can(no|'|’)?t (see|tell|be seen|determine)|not (visible|clear|discernible|shown)|unclear|hard to (see|tell))\b/i.test(match[2]))
    return { ok: unseen ? "absent" : match[1].toLowerCase(), note: match[2].trim().slice(0, 200) }
  }
  return { see: shot.must_see.map((item, index) => ({ item, ...answer(new RegExp(`^SEE\\s*${index + 1}\\s*:`, "i")) })),
    match: references.map((member) => {
      const read = features(member.look).map((feature, index) => ({ feature, ...answer(new RegExp(`^LOOK\\s+${escapeRegExp(member.name)}\\s+${index + 1}\\s*:`, "i")) }))
      const differs = read.filter((item) => item.ok === "no")
      const ok = differs.length ? "no" : read.some((item) => item.ok === "yes") ? "yes" : read.some((item) => item.ok === "absent") ? "absent" : "unanswered"
      return { name: member.name, ok, note: differs.map((item) => `${item.feature}: ${item.note || "differs"}`).join("; ").slice(0, 300) }
    }) }
}

/** What a reviewed shot still misses or has not shown: each must-see thing not answered yes (no, not
 * visible, or left unanswered), and cast members who do not match or whose match went unanswered. Only a
 * yes proves a must-see thing is there. */
export function shotProblems(shot) {
  if (!shot.review) return []
  const note = (item) => item.note ? ` (${item.note})` : ""
  return [...shot.review.see.filter((item) => item.ok !== "yes").map((item) => item.ok === "no" ? `not seen: ${item.item}${note(item)}`
      : item.ok === "absent" ? `not visible: ${item.item}${note(item)}` : `not confirmed (the vision model did not answer): ${item.item}`),
    ...shot.review.match.filter((item) => item.ok === "no" || item.ok === "unanswered").map((item) => item.ok === "no" ? `${item.name} does not match their still${item.note ? `: ${item.note}` : ""}`
      : `${item.name}'s match to their still is not confirmed (the vision model did not answer)`)]
}

/** The question for the whole storyboard's sheet: the story it tells without being told it, and its breaks. */
export function sequenceQuestion(shots) {
  return [`This is a storyboard of a film, one row per shot in order (shots ${shots.map((shot) => shot.number).join(", ")}): each row shows the shot's first frame, then its last frame (a black cell when the shot holds on one picture), labelled with the shot's number.`,
    "Without being told the story, say what happens: one line per shot, \"SHOT n: what happens\", naming who is where.",
    "Then a line \"BREAKS:\" and one line per place where a character, vehicle or place looks different from one shot to another, or where a shot does not follow from the one before it (who is ahead, where they are, which way they travel, the light), as \"- shot n: what\"; \"BREAKS: none\" when there are none."].join("\n")
}

/** The sequence answer as { narration: [lines], breaks: [lines] }. */
export function parseSequence(text) {
  const lines = String(text ?? "").split("\n").map((line) => line.replace(/\*\*/g, "").trim()).filter(Boolean)
  const at = lines.findIndex((line) => /^BREAKS\s*:/i.test(line))
  const narration = lines.slice(0, at < 0 ? undefined : at).filter((line) => /^SHOT\s*\d+/i.test(line)).map((line) => line.slice(0, 400))
  // A break may follow the label on its own line ("BREAKS: shot 1: her coat changes").
  const inline = at < 0 ? "" : lines[at].replace(/^BREAKS\s*:\s*/i, "").replace(/^[-*•]\s*/, "")
  const breaks = at < 0 || /^none\b/i.test(inline) ? [] : [...inline ? [inline.slice(0, 300)] : [], ...lines.slice(at + 1).filter((line) => /^[-*•]/.test(line)).map((line) => line.replace(/^[-*•]\s*/, "").slice(0, 300))]
    .filter((line) => !/^none\b/i.test(line))
  return { narration, breaks }
}
