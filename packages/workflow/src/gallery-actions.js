import { access, copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { clipFile, readShot } from "./screenshots.js"
import { fileHash } from "./video-use.js"
import { reservedName } from "./reserved-folder.js"

// What the gallery's video theater can do with a video, as the user asks it there: save the frame
// on screen as a picture, trim the video to a clip, put a take in the project or choose it for its
// shot of a film, or tell the agent that made it something about it (a note at a moment, a retake,
// a variation). Saving, trimming and
// placing run here, inside the project only, never over a file unless the user said to replace it;
// what is said to an agent goes to the NurelCode screen hosting the gallery (deliver), which sends
// it to the session that made the video once that session is free. Every action is the user's own:
// the page sends it only from the gallery's address, with its token.

export const ACTIONS = ["save-frame", "trim", "use-take", "tell", "redo", "variation", "finding", "choose", "approve-motion", "withdraw-motion"]
// The fields of a video shot the theater reads.
const INFO = "title file target prompt sound plan seconds size fps seed preset engine requested_engine loras loras_confirmed loras_invalid requested_loras warnings adjustments times sheetTimes motionTable soundTable cuts description question agent session task madeBy continues variationOf trimmedFrom purpose motionPreview studioStage previs original"
// What the user may write to the agent, and the body the page may send (a frame PNG fits easily).
const LIMITS = { text: 4000, png: 20 * 1024 * 1024 }

/**
 * What the theater shows about one video shot: its clip, its timing, its review and what it was
 * made as. undefined when there is no such video shot.
 */
export async function shotInfo(workspace, id) {
  const shot = await readShot(workspace, id)
  if (shot?.kind !== "video") return undefined
  const pick = (keys) => Object.fromEntries(keys.filter((key) => shot[key] !== undefined).map((key) => [key, shot[key]]))
  const continuity = (await import("./continuity.js").then((module) => module.continuityByShot(workspace), () => new Map())).get(shot.id)
  return { id: shot.id, at: shot.at, frames: shot.frames.map((frame) => frame.name), ...(shot.clip === `${shot.id}.mp4` ? { clip: shot.clip } : {}), ...(continuity ? { continuity } : {}),
    ...pick(INFO.split(" ")) }
}

/**
 * One action from the theater: { kind, id (the video shot), at? (seconds), text?, output?, replace?,
 * from?, to?, png? (base64), tell?, plan?, number? }. Resolves { message, file? , queued? }; a refusal throws with
 * why. deliver({ shot, text }) says text to the session that made shot, resolving { queued } or
 * throwing; ffmpeg finds NurelCode's FFmpeg (src/plugins/ffmpeg/install.js), for trimming and Godot.
 */
export async function galleryAction({ workspace, body, deliver, ffmpeg }) {
  if (!ACTIONS.includes(body?.kind)) throw new Error(`The gallery does ${ACTIONS.join(", ")}`)
  const shot = await readShot(workspace, body.id)
  if (shot?.kind !== "video") throw new Error("There is no such video in the gallery any more")
  if (body.kind === "approve-motion" || body.kind === "withdraw-motion") {
    const { decidePreview } = await import("./plugins/video/preview.js")
    return decidePreview(workspace, shot, body.kind === "approve-motion")
  }
  const moment = Number.isFinite(body.at) && body.at >= 0 ? ` at ${body.at.toFixed(2)} s${Number.isFinite(shot.fps) ? ` (frame ${Math.round(body.at * shot.fps) + 1})` : ""}` : ""
  const about = `${shot.file ?? shot.title ?? "a video"} (screens: ${shot.id})`
  const say = async (text) => {
    if (!deliver) throw new Error("No NurelCode screen is there to take this to the agent: open the gallery from NurelCode")
    return deliver({ shot, text: `[From the gallery] ${text}` })
  }
  // The user's word on a continuity finding: accepted for the film (with why) or dismissed (the supervisor was wrong).
  if (body.kind === "finding") {
    const { setFinding } = await import("./continuity.js")
    if (!["accepted", "dismissed", "open"].includes(body.status)) throw new Error("A finding is accepted, dismissed or open")
    await setFinding(workspace, String(body.finding ?? ""), body.status, typeof body.text === "string" ? body.text : undefined)
    return { message: `${body.finding} is ${body.status}` }
  }
  // The take the user chose for its shot (the plan and number the page drew it under, which must still be its own).
  if (body.kind === "choose") {
    const { chooseTake } = await import("./storyboard.js")
    await chooseTake(workspace, body.plan, body.number, shot.id)
    return { message: `${shot.file ?? shot.id} is the chosen take of shot ${body.number}` }
  }
  if (["tell", "redo", "variation"].includes(body.kind)) {
    const text = typeof body.text === "string" ? body.text.trim().slice(0, LIMITS.text) : ""
    if (body.kind === "tell" && !text) throw new Error("Write what to tell the agent")
    const said = body.kind === "tell" ? `About ${about}${moment}: ${text}`
      : body.kind === "redo" ? `Please make ${about} again${text ? `: ${text}` : ""}${moment ? ` (look${moment})` : ""}. Keep its seed and image unless what is wrong needs them changed, and read the review of the new take before using it.`
        : `Please make a variation of ${about}, giving it as variation_of (${shot.file ?? "that take"})${text ? `, changing: ${text}` : ""}.`
    const sent = await say(said)
    return { message: sent?.queued ? "Queued: the agent gets it when its turn ends" : "Sent to the agent", ...(sent?.queued ? { queued: true } : {}) }
  }
  const root = await realpath(workspace)
  const output = await projectOutput(root, body.output, body.kind === "save-frame" ? [".png"] : body.kind === "use-take" ? [".mp4", ".ogv"] : [".mp4"], body.replace === true)
  const clip = shot.clip ? await clipFile(workspace, shot.clip) : new Error("no clip")
  if (body.kind === "save-frame") {
    const png = Buffer.from(typeof body.png === "string" ? body.png : "", "base64")
    if (png.length < 8 || png.length > LIMITS.png || png.subarray(1, 4).toString() !== "PNG") throw new Error("The frame did not arrive as a PNG")
    await writeFile(output.file, png)
    if (body.tell) await say(`The user saved the frame of ${about}${moment} as ${output.relative}.`)
    return { message: `Saved ${output.relative}`, file: output.relative }
  }
  if (clip instanceof Error) throw new Error("The gallery keeps no clip of this video to work from")
  if (body.kind === "use-take") {
    const godot = output.file.endsWith(".ogv")
    if (godot) await encode({ ffmpeg, args: ["-i", clip, "-map", "0:v:0", "-map", "0:a:0?"], target: "godot", output: output.file })
    else await copyFile(clip, output.file)
    if (body.tell !== false) await say(`The user put ${about} in the project as ${output.relative}${godot ? " (converted to Ogg Theora)" : ""}: it is the take to use there.`)
    return { message: `${output.relative} is this take now`, file: output.relative }
  }
  // trim
  const from = Number(body.from)
  const to = Number(body.to)
  if (!(Number.isFinite(from) && Number.isFinite(to) && from >= 0 && to - from >= 0.1)) throw new Error("Mark where the clip starts and ends (I and O), at least a tenth of a second apart")
  await encode({ ffmpeg, args: ["-ss", String(from), "-to", String(to), "-i", clip, "-map", "0:v:0", "-map", "0:a:0?"], target: "web", output: output.file })
  const recorded = await recordTrim({ workspace, shot, file: output.file, relative: output.relative, from, to, ffmpeg })
  if (body.tell) await say(`The user trimmed ${about} to ${from.toFixed(2)}-${to.toFixed(2)} s as ${output.relative} (screens: ${recorded}).`)
  return { message: `Trimmed to ${output.relative}`, file: output.relative, shot: recorded }
}

// output as a path inside root (never .git or .nurel) with one of extensions, its folder made; an
// existing file only when replace says so.
async function projectOutput(root, output, extensions, replace) {
  if (typeof output !== "string" || !output.trim() || output.includes("\0")) throw new Error("Give the path in the project to save it as")
  const file = path.resolve(root, output.trim())
  const relative = path.relative(root, file)
  if (relative.startsWith("..") || path.isAbsolute(relative) || reservedName(relative.split(path.sep)[0])) throw new Error(`${output} is outside the project (or inside .git or .nurel)`)
  if (!extensions.includes(path.extname(file).toLowerCase())) throw new Error(`Save it as ${extensions.join(" or ")}`)
  await mkdir(path.dirname(file), { recursive: true })
  const real = await realpath(path.dirname(file))
  if (real !== root && !real.startsWith(`${root}${path.sep}`)) throw new Error(`${output} leads outside the project`)
  if (!replace && await access(file).then(() => true, () => false)) throw new Error(`${relative} exists: say to replace it`)
  return { file, relative }
}

// An encode of args' input for target (web or godot) into output, through a scratch file.
async function encode({ ffmpeg, args, target, output }) {
  const { findFFmpeg } = await import("./plugins/ffmpeg/install.js")
  const { ENCODE, ffmpeg: run } = await import("./plugins/ffmpeg/run.js")
  const found = await (ffmpeg ?? findFFmpeg)({})
  if (!found) throw new Error("NurelCode's FFmpeg is not set up here (nurelcode plugin add ffmpeg)")
  const scratch = await mkdtemp(path.join(tmpdir(), "nurel-gallery-"))
  try {
    const out = path.join(scratch, `out${ENCODE[target].extension}`)
    await run(found, [...args, ...ENCODE[target].video, ...ENCODE[target].audio, ...ENCODE[target].format, "-y", out], { cwd: scratch, timeoutMs: 600000 })
    await copyFile(out, output)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

// A trimmed clip recorded as a video shot of its own (its frames, by FFmpeg, not described), so the
// gallery shows it beside the take it came from. Resolves its shot id.
async function recordTrim({ workspace, shot, file, relative, from, to, ffmpeg }) {
  const { ffmpegFrames } = await import("./plugins/ffmpeg/run.js")
  const { recordMedia } = await import("./plugins/media.js")
  const read = await ffmpegFrames({ file, count: 4, ...(ffmpeg ? { ffmpeg } : {}) })
  if (!read?.frames) return undefined
  const recorded = await recordMedia({ workspace, frames: read.frames, kind: "video", owner: { ...(shot.task ? { task: shot.task } : {}) }, context: { sessionID: shot.session ?? undefined },
    agent: "you", native: false, clip: file, unseen: "Trimmed by the user in the gallery; nothing has described it yet.",
    question: `Frames of ${relative}, trimmed by the user from ${shot.file ?? shot.id} (${from.toFixed(2)}-${to.toFixed(2)} s).`,
    fields: { title: relative, file: relative, trimmedFrom: shot.id, from, to, times: read.times, framesBy: read.by, sha256: await fileHash(file), ...(shot.fps ? { fps: shot.fps } : {}), madeBy: "trimmed in the gallery" } })
  return recorded.shot
}
