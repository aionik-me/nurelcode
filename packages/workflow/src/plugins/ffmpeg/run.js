import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { runTool } from "../libraries.js"
import { findFFmpeg } from "./install.js"

// What NurelCode's video tools do with its FFmpeg (./install.js): read a video's streams (probe),
// make it ready for where a project plays it (convert), take frames from it for review (frames), and
// measure its sound against its picture (soundReport). workflow_video_compose (./compose.js) builds
// on these. Every run is a plain execFile of ffmpeg or ffprobe with arguments, never a shell, in a
// scratch folder of its own, so file names never need quoting inside a filter graph.

// One ffmpeg run: quiet but for errors, never reading stdin, in cwd, within timeoutMs.
export function ffmpeg(found, args, { cwd, timeoutMs = 600000, signal, run = runTool } = {}) {
  // Each input is read through the file protocol alone: a cloned project's ".mp4" that is really a
  // playlist never fetches a URL or opens another protocol. A generated source (lavfi) names none.
  const inputs = args.flatMap((arg, index) => arg === "-i" && args[index - 1] !== "lavfi" ? ["-protocol_whitelist", "file", arg] : [arg])
  return run(found.ffmpeg, ["-hide_banner", "-nostdin", "-loglevel", "error", ...inputs], { cwd, timeoutMs, signal })
}

/**
 * A video's streams, as ffprobe reads them: { seconds, video: { codec, width, height, fps } | undefined,
 * audio: { codec, rate, channels } | undefined }. Throws when ffprobe cannot read it.
 */
export async function probe(found, file, { signal, run = runTool } = {}) {
  const { stdout } = await run(found.ffprobe, ["-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name,width,height,r_frame_rate,avg_frame_rate,sample_rate,channels,duration",
    "-of", "json", "-protocol_whitelist", "file", file], { timeoutMs: 60000, signal }).catch((error) => { throw new Error(`FFmpeg cannot read ${path.basename(file)} as a video: ${error.message}`) })
  const read = JSON.parse(stdout)
  const streams = read.streams ?? []
  const video = streams.find((stream) => stream.codec_type === "video")
  const audio = streams.find((stream) => stream.codec_type === "audio")
  const seconds = Number(read.format?.duration ?? video?.duration ?? audio?.duration)
  const rate = (value) => {
    const [top, bottom] = String(value ?? "").split("/").map(Number)
    return top > 0 && bottom > 0 ? Math.round(top / bottom * 1000) / 1000 : undefined
  }
  return { seconds: Number.isFinite(seconds) ? Math.round(seconds * 1000) / 1000 : undefined,
    video: video ? { codec: video.codec_name, width: video.width, height: video.height, fps: rate(video.avg_frame_rate) ?? rate(video.r_frame_rate),
      ...(Number.isFinite(Number(video.duration)) ? { seconds: Math.round(Number(video.duration) * 1000) / 1000 } : {}) } : undefined,
    audio: audio ? { codec: audio.codec_name, rate: Number(audio.sample_rate) || undefined, channels: audio.channels } : undefined }
}

// Encoder arguments per target: web an H.264 MP4 with AAC every browser plays (moov first, so it
// starts before it has loaded), godot an Ogg Theora with Vorbis, the only video Godot 4 plays.
export const ENCODE = {
  web: { extension: ".mp4", video: ["-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart"], audio: ["-c:a", "aac", "-b:a", "160k"], format: ["-f", "mp4"] },
  godot: { extension: ".ogv", video: ["-c:v", "libtheora", "-q:v", "7", "-pix_fmt", "yuv420p"], audio: ["-c:a", "libvorbis", "-q:a", "5"], format: ["-f", "ogg"] },
}

/**
 * A video made ready for where a project plays it (target web or godot, as ENCODE), its size, frame
 * rate and sound kept, written to output; its first frame as a PNG to poster when given. target
 * "poster" writes only poster. Resolves { seconds, frames, sound, by } as Blender's videoConvert does,
 * or undefined without an FFmpeg, or { error } when FFmpeg could not.
 */
export async function ffmpegConvert({ file, target, output, poster, context = {}, machine, workspace, deadline = Infinity, env = process.env, ffmpeg: find = findFFmpeg, timeoutMs = 600000, run = runTool }) {
  const found = await find({ env })
  if (!found) return undefined
  return withSlot({ machine, label: `ffmpeg ${target} ${path.basename(file)}`, workspace, deadline, context, timeoutMs }, async (scratch) => {
    const read = await probe(found, file, { signal: context.abort, run })
    const limit = Math.max(1000, Math.min(timeoutMs, deadline - Date.now()))
    if (target !== "poster") {
      const encode = ENCODE[target]
      const out = path.join(scratch, `out${encode.extension}`)
      await ffmpeg(found, ["-i", file, "-map", "0:v:0", ...(read.audio ? ["-map", "0:a:0", ...encode.audio] : ["-an"]), ...encode.video, ...encode.format, "-y", out],
        { cwd: scratch, timeoutMs: limit, signal: context.abort, run })
      await copyFile(out, output)
    }
    if (poster) {
      await ffmpeg(found, ["-i", file, "-frames:v", "1", "-update", "1", "-y", path.join(scratch, "poster.png")], { cwd: scratch, timeoutMs: 60000, signal: context.abort, run })
      await copyFile(path.join(scratch, "poster.png"), poster)
    }
    const duration = read.video?.seconds ?? read.seconds
    return { seconds: read.seconds, frames: read.video?.fps && duration ? Math.round(read.video.fps * duration) : undefined, sound: Boolean(read.audio), by: found.label }
  }).catch((error) => {
    context.abort?.throwIfAborted()
    if (error?.name === "TimeoutError") throw error
    return { error: `FFmpeg could not convert the video: ${error.message}` }
  })
}

/**
 * count frames of a video, evenly spaced (each in the middle of its stretch), as PNGs: { frames,
 * times, width, height, seconds, by } as Blender's videoFrames gives them, undefined without an
 * FFmpeg, or { error } when FFmpeg cannot read it. last: the very last frame only, for a clip that
 * goes on from it.
 */
export async function ffmpegFrames({ file, count = 4, last = false, at, context = {}, env = process.env, ffmpeg: find = findFFmpeg, run = runTool }) {
  const found = await find({ env })
  if (!found) return undefined
  const scratch = await mkdtemp(path.join(tmpdir(), "nurel-ffmpeg-frames-"))
  try {
    const read = await probe(found, file, { signal: context.abort, run })
    if (!read.video) return { error: `${path.basename(file)} has no video stream` }
    // A file that states no length (a WebM or Matroska written as a stream) is measured by its last
    // video packet's time, so the frames are not all taken at 0 s.
    const seconds = read.video.seconds ?? read.seconds ?? (await run(found.ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time", "-of", "csv=p=0", "-protocol_whitelist", "file", file],
      { timeoutMs: 120000, signal: context.abort })).stdout.split("\n").reduce((end, line) => Math.max(end, Number.parseFloat(line) || 0), 0)
    // Seek on the picture timeline. A soundtrack may keep playing after the last video frame.
    const interval = read.video.fps ? 1 / read.video.fps : 0
    if (last) {
      // Decode through the end, replacing the file until the last frame wins.
      await ffmpeg(found, ["-ss", String(Math.max(0, seconds - Math.max(0.5, interval * 2))), "-i", file, "-map", "0:v:0", "-update", "1", "-y", "last.png"], { cwd: scratch, timeoutMs: 60000, signal: context.abort, run })
      return { frames: [await readFile(path.join(scratch, "last.png"))], times: [Math.round(seconds * 100) / 100], width: read.video.width, height: read.video.height, seconds, by: found.label }
    }
    const latest = Math.max(0, Math.floor((seconds - interval) * 100) / 100)
    if (at !== undefined && (!Array.isArray(at) || !at.length || at.length > 8 || !Number.isFinite(seconds)
      || at.some((time) => !Number.isFinite(time) || time < 0 || time >= seconds)))
      return { error: `Need 1–8 sample times within the ${seconds} s video` }
    const times = at ?? Array.from({ length: count }, (_, index) => Math.min(Math.round((index + 0.5) * seconds / count * 100) / 100, latest))
    const frames = []
    for (const [index, time] of times.entries()) {
      const scale = at ? ["-vf", "scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease"] : []
      await ffmpeg(found, ["-ss", String(time), "-i", file, "-map", "0:v:0", ...scale, "-frames:v", "1", "-update", "1", "-y", `frame-${index}.png`], { cwd: scratch, timeoutMs: 60000, signal: context.abort, run })
      frames.push(await readFile(path.join(scratch, `frame-${index}.png`)))
    }
    return { frames, times, width: read.video.width, height: read.video.height, seconds, by: found.label }
  } catch (error) {
    context.abort?.throwIfAborted()
    return { error: error.message }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

/**
 * What a video's sound does over time beside what its picture does, measured, for a reviewer to
 * judge whether they belong together (an engine heard while its propeller turns; no sound when
 * something visibly happens; music nobody asked for). Nothing here listens: it measures, per stretch
 * of the clip (half a second, longer for long clips), the sound's loudness (EBU R128 momentary,
 * LUFS), where its energy sits (shares below 250 Hz, 250 Hz-2 kHz and above 2 kHz) and its
 * character (spectral flatness: tonal, mixed or noisy), and how much the picture moves (mean change
 * between frames). picture is a spectrogram of the whole
 * sound, with its time and frequency axes, which a vision model reads beside the frames.
 * Resolves { sound: false } for a video without a sound track, else { sound: true, rows, loudness,
 * silent, picture, table }, or undefined without an FFmpeg; { error } when FFmpeg cannot read it.
 */
export async function soundReport({ file, context = {}, env = process.env, ffmpeg: find = findFFmpeg, run = runTool }) {
  const found = await find({ env })
  if (!found) return undefined
  const scratch = await mkdtemp(path.join(tmpdir(), "nurel-ffmpeg-sound-"))
  try {
    const read = await probe(found, file, { signal: context.abort, run })
    if (!read.audio) return { sound: false, seconds: read.seconds, table: "The video has no sound track." }
    // Each chain ends in an output the null muxer takes: a filter graph must have one. Loudness is EBU
    // R128 momentary (every 0.1 s); each band's level is the RMS of 0.1 s blocks of it.
    const band = (name, filters) => `[${name}]${filters},asetnsamples=n=4800:p=0,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level,ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file=${name}.txt[${name}out]`
    const graph = [
      "[0:a]aresample=48000,asplit=5[loud][low][mid][high][flat]",
      "[loud]ebur128=metadata=1,ametadata=mode=print:key=lavfi.r128.M:file=loud.txt[loudout]",
      band("low", "lowpass=f=250,lowpass=f=250"), band("mid", "highpass=f=250,highpass=f=250,lowpass=f=2000,lowpass=f=2000"), band("high", "highpass=f=2000,highpass=f=2000"),
      "[flat]aspectralstats=measure=flatness,ametadata=mode=print:file=flat.txt[flatout]",
      ...(read.video ? ["[0:v]scale=160:-2,tblend=all_mode=difference,signalstats,metadata=mode=print:key=lavfi.signalstats.YAVG:file=motion.txt[motion]"] : []),
    ].join(";")
    await ffmpeg(found, ["-i", file, "-filter_complex", graph, ...["loudout", "lowout", "midout", "highout", "flatout", ...(read.video ? ["motion"] : [])].flatMap((name) => ["-map", `[${name}]`]), "-f", "null", "-"],
      { cwd: scratch, timeoutMs: 180000, signal: context.abort, run })
    await ffmpeg(found, ["-i", file, "-filter_complex", "[0:a]showspectrumpic=s=960x240:legend=1:scale=log:fscale=log:color=intensity:gain=2", "-frames:v", "1", "-update", "1", "-y", "spectrum.png"],
      { cwd: scratch, timeoutMs: 120000, signal: context.abort, run })
    const series = async (name, key) => metadataSeries(await readFile(path.join(scratch, `${name}.txt`), "utf8").catch(() => ""), key)
    const loud = await series("loud", "lavfi.r128.M")
    const bands = { low: await series("low", "lavfi.astats.Overall.RMS_level"), mid: await series("mid", "lavfi.astats.Overall.RMS_level"), high: await series("high", "lavfi.astats.Overall.RMS_level") }
    const flatness = await series("flat", /^lavfi\.aspectralstats\.1\.flatness$/)
    const motion = read.video ? await series("motion", "lavfi.signalstats.YAVG") : []
    const seconds = read.seconds ?? Math.max(0, ...loud.map((point) => point.time))
    const step = seconds <= 8 ? 0.5 : seconds <= 30 ? 1 : Math.ceil(seconds / 30)
    const rows = []
    for (let from = 0; from < seconds - 0.05; from += step) {
      const to = Math.min(seconds, from + step)
      const within = (points) => points.filter((point) => point.time >= from && point.time < to && Number.isFinite(point.value)).map((point) => point.value)
      const levels = within(loud).filter((value) => value > -120)
      const energy = Object.fromEntries(Object.entries(bands).map(([name, points]) => [name, within(points).filter((value) => value > -150).reduce((sum, value) => sum + 10 ** (value / 10), 0)]))
      const total = energy.low + energy.mid + energy.high
      rows.push({ from: round(from, 1), to: round(to, 1), loudness: levels.length ? round(energyMean(levels), 1) : -120,
        ...(total > 0 ? { bands: { low: round(energy.low / total, 2), mid: round(energy.mid / total, 2), high: round(energy.high / total, 2) } } : {}),
        flatness: mean(within(flatness)), motion: mean(within(motion)) })
    }
    const audible = rows.filter((row) => row.loudness > SILENT)
    const loudness = audible.length ? round(energyMean(audible.map((row) => row.loudness)), 1) : undefined
    const silent = spans(rows.filter((row) => row.loudness <= SILENT))
    return { sound: true, seconds, rows, loudness, silent, picture: await readFile(path.join(scratch, "spectrum.png")), table: soundTable({ rows, loudness, silent, picture: Boolean(read.video) }), by: found.label }
  } catch (error) {
    context.abort?.throwIfAborted()
    return { error: `FFmpeg could not measure the sound: ${error.message}` }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

// Below this momentary loudness a stretch is silent (LUFS).
const SILENT = -50

/** soundReport's measurements as the reviewer and the agent read them: one line per stretch of the clip. */
export function soundTable({ rows, loudness, silent, picture = true }) {
  const lines = rows.map((row) => [`${row.from.toFixed(1)}-${row.to.toFixed(1)} s`, row.loudness <= SILENT ? "silent" : `${row.loudness.toFixed(0)} LUFS ${level(row.loudness)}`,
    row.loudness <= SILENT ? "" : `${spread(row.bands)}, ${character(row.flatness)}`, ...(picture ? [`picture ${movement(row.motion)}`] : [])].filter(Boolean).join(" | "))
  return [`Sound measured by NurelCode (nothing listened to it): ${loudness === undefined ? "silent throughout" : `about ${loudness.toFixed(0)} LUFS overall`}`
    + `${silent.length ? `; silent at ${silent.map((span) => `${span.from.toFixed(1)}-${span.to.toFixed(1)} s`).join(", ")}` : ""}.`,
  "Each line gives where the sound's energy sits: deep (below 250 Hz: engines, rumble, drones, thunder, bass), mid (250 Hz-2 kHz: voices, most instruments, footsteps) and high (above 2 kHz: hiss, wind, birds, cymbals, sizzle); "
    + "and its character: tonal (a steady pitch: a motor, a hum, a held note), mixed, or noisy (wind, rain, crowds, static).",
  ...lines].join("\n")
}

function level(loudness) {
  return loudness < -35 ? "(quiet)" : loudness < -20 ? "(moderate)" : "(loud)"
}

// The bands' shares of a stretch's energy, the largest first.
function spread(bands) {
  if (!bands) return "bands unknown"
  return Object.entries({ deep: bands.low, mid: bands.mid, high: bands.high }).toSorted((a, b) => b[1] - a[1]).map(([name, share]) => `${Math.round(share * 100)}% ${name}`).join(" ")
}

function character(flatness) {
  if (!Number.isFinite(flatness)) return "character unknown"
  return flatness < 0.1 ? "tonal" : flatness < 0.35 ? "mixed" : "noisy"
}

function movement(motion) {
  if (!Number.isFinite(motion)) return "motion unknown"
  return motion < 1 ? "still" : motion < 4 ? "moving slightly" : motion < 10 ? "moving" : "moving fast or cutting"
}

// The values of key (a name or a pattern) in an ametadata/metadata print file, each with the
// pts_time of the frame it was printed for.
export function metadataSeries(text, key) {
  const points = []
  const state = { time: undefined }
  for (const line of text.split("\n")) {
    const frame = /pts_time:(-?[\d.]+)/.exec(line)
    if (frame) { state.time = Number(frame[1]); continue }
    const pair = /^([^=]+)=(.*)$/.exec(line.trim())
    if (!pair || state.time === undefined) continue
    if (typeof key === "string" ? pair[1] === key : key.test(pair[1])) points.push({ time: state.time, value: Number(pair[2]) })
  }
  return points
}

// Loudness values (dB) averaged as the energy they stand for, not as numbers.
function energyMean(levels) {
  return 10 * Math.log10(levels.reduce((sum, value) => sum + 10 ** (value / 10), 0) / levels.length)
}

function mean(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : undefined
}

function round(value, places) {
  return Math.round(value * 10 ** places) / 10 ** places
}

// Consecutive rows as spans of time.
function spans(rows) {
  return rows.reduce((list, row) => {
    const last = list.at(-1)
    if (last && Math.abs(last.to - row.from) < 0.01) last.to = row.to
    else list.push({ from: row.from, to: row.to })
    return list
  }, [])
}

// Work holding one of the machine's heavy-command slots (encoding takes every core) and a scratch
// folder, both let go after.
export async function withSlot({ machine, label, workspace, deadline = Infinity, context = {}, timeoutMs = 600000 }, work) {
  const settings = machine ? await machine.settings() : undefined
  const held = machine ? await machine.acquire({ command: label, project: workspace, until: Math.min(deadline, Date.now() + settings.waitMs), holdMs: timeoutMs + 60000, signal: context.abort,
    onWait: (turn) => context.metadata?.({ title: `FFmpeg: waiting for a heavy-command slot (${turn.ahead} ahead)` }) }) : undefined
  const scratch = await mkdtemp(path.join(tmpdir(), "nurel-ffmpeg-")).catch(async (error) => {
    await held?.release().catch(() => undefined)
    throw error
  })
  return Promise.resolve().then(() => work(scratch)).finally(async () => {
    await held?.release().catch(() => undefined)
    await rm(scratch, { recursive: true, force: true })
  })
}
