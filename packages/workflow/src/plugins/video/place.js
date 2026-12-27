import { randomUUID } from "node:crypto"
import { copyFile, lstat, open, rm } from "node:fs/promises"
import path from "node:path"
import { videoConvert } from "../blender/run.js"
import { findBlender } from "../blender/install.js"
import { findFFmpeg } from "../ffmpeg/install.js"
import { ffmpegConvert } from "../ffmpeg/run.js"
import { writeResult } from "../media.js"

// Where a made video goes in a project, for the video tools (workflow_video, workflow_video_edit):
//   target "web": an MP4 every browser plays (H.264 video), with a poster frame beside it
//     (<name>.poster.png): the model's MP4 as it is when it is H.264 already, else converted.
//   target "godot": an Ogg Theora file (.ogv), the only video Godot 4 plays itself (VideoStreamPlayer
//     with a VideoStreamTheora), converted from the model's MP4, which stays in .nurel/artifacts.
//   no target: the model's MP4 as it is.
// Converting uses NurelCode's FFmpeg when it is set up (src/plugins/ffmpeg/run.js), else Blender's own
// FFmpeg (src/plugins/blender/convert.py).

export const TARGETS = { web: "an H.264 MP4 and a poster frame for a web page", godot: "an Ogg Theora .ogv for a Godot 4 VideoStreamPlayer" }
// Codecs every current browser plays in an MP4.
const BROWSER = ["avc1", "avc3"]

/** The output extensions a target takes. */
export function targetExtensions(target) {
  return target === "godot" ? [".ogv"] : [".mp4"]
}

/**
 * Refuses a target that cannot be met here before any model is asked: godot needs FFmpeg or Blender
 * to convert. Resolves the converter found (undefined with neither) for later steps.
 */
export async function checkTarget(target, { env = process.env, find = findBlender, ffmpeg = findFFmpeg } = {}) {
  if (target === undefined) return undefined
  if (!Object.hasOwn(TARGETS, target)) throw new Error(`target is web (${TARGETS.web}) or godot (${TARGETS.godot})`)
  const converter = await converterFor({ env, find, ffmpeg })
  if (target === "godot" && !converter) throw new Error("Not asked: Godot plays only Ogg Theora video, which NurelCode converts with its FFmpeg, and it is not set up here. The user adds it with nurelcode plugin add ffmpeg; or make the video without target and play it in a web page instead.")
  return converter
}

// What converts videos here: NurelCode's FFmpeg, else Blender's. { convert(options) } like
// videoConvert, or undefined with neither.
async function converterFor({ env, find, ffmpeg }) {
  const own = await ffmpeg({ env }).catch(() => undefined)
  if (own) return { label: own.label, convert: (options) => ffmpegConvert({ ...options, ffmpeg: async () => own }) }
  const blender = await find({ env })
  if (blender) return { label: blender.label, convert: (options) => videoConvert({ ...options, find: async () => blender }) }
}

/**
 * The first video track's codec in an MP4 file (its sample entry: avc1, hvc1, av01, vp09…), or
 * undefined when the file has none that can be read. Only the boxes' headers and the movie box are read.
 */
export async function mp4VideoCodec(file) {
  const handle = await open(file, "r")
  try {
    const size = (await handle.stat()).size
    const header = Buffer.alloc(16)
    // The top-level boxes, to the movie box (moov), which holds every track's sample description.
    for (let at = 0; at + 8 <= size;) {
      await handle.read(header, 0, 16, at)
      const small = header.readUInt32BE(0)
      const type = header.toString("latin1", 4, 8)
      const length = small === 1 ? Number(header.readBigUInt64BE(8)) : small === 0 ? size - at : small
      if (length < 8) return undefined
      if (type === "moov") {
        if (length > 64 * 1024 * 1024) return undefined
        const movie = Buffer.alloc(length)
        await handle.read(movie, 0, length, at)
        return videoEntry(movie)
      }
      at += length
    }
    return undefined
  } finally {
    await handle.close()
  }
}

// The video sample entry of the first video track (handler "vide") in a movie box.
function videoEntry(movie) {
  for (let at = movie.indexOf("hdlr", 0, "latin1"); at >= 0; at = movie.indexOf("hdlr", at + 4, "latin1")) {
    if (movie.toString("latin1", at + 12, at + 16) !== "vide") continue
    const stsd = movie.indexOf("stsd", at, "latin1")
    if (stsd < 0) return undefined
    // stsd: version and flags (4), entry count (4), then the first entry's size (4) and its format (4).
    return movie.toString("latin1", stsd + 16, stsd + 20)
  }
  return undefined
}

/**
 * Puts the model's MP4 (made, a file in .nurel/artifacts) where target wants it, at asked (resultPath's
 * { file, relative } for an output with targetExtensions). ready() is asked before anything is written
 * into the project. Resolves { file (relative), poster? (relative), clip (an MP4 a browser plays, for the
 * gallery), mp4 (where the model's MP4 stays, when not at file), codec, converted, warning? }.
 */
export async function placeVideo({ made, asked, mute = false, directory, target, ready = async () => {}, context = {}, workspace, machine, deadline, env = process.env, find = findBlender, ffmpeg = findFFmpeg }) {
  const codec = await mp4VideoCodec(made.file).catch(() => undefined)
  if (target === undefined) {
    await ready()
    // Project takes are reviewed before assembly. Remove model-generated sound
    // here so a silent project never reviews audio that will be discarded.
    if (mute) {
      const found = await ffmpeg({ env })
      if (!found) throw new Error("Muting a project take requires FFmpeg")
      const tools = await import("../ffmpeg/run.js")
      await writeResult(asked.file, async (temporary) => {
        await tools.ffmpeg(found, ["-i", made.file, "-map", "0:v:0", "-c:v", "copy", "-an", "-y", temporary],
          { timeoutMs: Math.max(1000, Math.min(60000, (deadline ?? Infinity) - Date.now())), signal: context.abort })
        await ready()
      })
    } else await writeResult(asked.file, (temporary) => copyFile(made.file, temporary))
    await rm(made.file, { force: true })
    return { file: asked.relative, clip: asked.file, codec, converted: false }
  }
  // A poster file already there (the user's, or an earlier take's) is never replaced: this poster then
  // gets a name of its own, and the answer says so.
  const named = target === "web" ? path.join(path.dirname(asked.file), `${path.basename(asked.file, path.extname(asked.file))}.poster.png`) : undefined
  const taken = named !== undefined && await lstat(named).then(() => true, () => false)
  const posterFile = taken ? `${named.slice(0, -".png".length)}-${randomUUID().slice(0, 8)}.png` : named
  const posterRelative = posterFile && path.relative(directory, posterFile)
  const posterNote = taken ? ` ${path.relative(directory, named)} was there already, so the poster is ${posterRelative}.` : ""
  if (target === "web" && BROWSER.includes(codec)) {
    // H.264 already: the model's file as it is, and only its first frame from Blender.
    await ready()
    await writeResult(asked.file, (temporary) => copyFile(made.file, temporary))
    await rm(made.file, { force: true })
    const poster = await firstFrame({ made: asked, posterFile, context, workspace, machine, deadline, env, find, ffmpeg })
    return { file: asked.relative, ...(poster ? { poster: posterRelative } : {}), clip: asked.file, codec, converted: false,
      ...(poster ? posterNote ? { warning: posterNote.trim() } : {} : { warning: "No poster frame: NurelCode's FFmpeg is not set up here to draw one (nurelcode plugin add ffmpeg)." }) }
  }
  const converter = await converterFor({ env, find, ffmpeg })
  if (!converter) {
    // web without Blender: the model's file as it is, said to need a browser that plays its codec.
    await ready()
    await writeResult(asked.file, (temporary) => copyFile(made.file, temporary))
    await rm(made.file, { force: true })
    return { file: asked.relative, clip: asked.file, codec, converted: false,
      warning: `The video is ${codec ?? "of an unknown codec"}, not H.264, so some browsers will not play it, and NurelCode's FFmpeg is not set up here to convert it or draw a poster frame (nurelcode plugin add ffmpeg).` }
  }
  context.metadata?.({ title: `Video: converting for ${target === "web" ? "the web (H.264)" : "Godot (Ogg Theora)"}` })
  await ready()
  // Two takes to one output draw at once: each poster's temporary is its own.
  const posterTemporary = posterFile ? `${posterFile}.${randomUUID().slice(0, 8)}.tmp.png` : undefined
  const converted = await writeResult(asked.file, async (temporary) => {
    const done = await converter.convert({ workspace, file: made.file, target, output: temporary, poster: posterTemporary, context, machine, deadline, env })
    if (!done || done.error) throw new Error(`${done?.error ?? `${converter.label} is not there to convert it`}; the model's MP4 stays at ${path.relative(directory, made.file)}`)
    return done
  }).catch(async (error) => {
    if (posterTemporary) await rm(posterTemporary, { force: true })
    throw error
  })
  if (posterTemporary) await writeResult(posterFile, (temporary) => copyFile(posterTemporary, temporary)).finally(() => rm(posterTemporary, { force: true }))
  if (target === "web") {
    await rm(made.file, { force: true })
    return { file: asked.relative, poster: posterRelative, clip: asked.file, codec: "avc1", converted: true, sound: converted.sound, ...(posterNote ? { warning: posterNote.trim() } : {}) }
  }
  // godot: the .ogv in the project, the model's MP4 kept for a page or the gallery (browsers do not all play Theora).
  return { file: asked.relative, clip: made.file, mp4: path.relative(directory, made.file), codec: "theora", converted: true, sound: converted.sound }
}

// The first frame of a video as a PNG at posterFile, by FFmpeg or Blender, or undefined with neither.
async function firstFrame({ made, posterFile, context, workspace, machine, deadline, env, find, ffmpeg }) {
  const converter = await converterFor({ env, find, ffmpeg })
  if (!converter) return undefined
  const temporary = `${posterFile}.${randomUUID().slice(0, 8)}.tmp.png`
  try {
    const done = await converter.convert({ workspace, file: made.file, target: "poster", poster: temporary, context, machine, deadline, env })
    if (!done || done.error) return undefined
    await writeResult(posterFile, (file) => copyFile(temporary, file))
    return posterFile
  } finally {
    await rm(temporary, { force: true })
  }
}
