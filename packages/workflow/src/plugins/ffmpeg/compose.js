import { randomUUID } from "node:crypto"
import { copyFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { listShots, shotTask } from "../../screenshots.js"
import { fileHash, VIDEO_FILES } from "../../video-use.js"
import { resultPath, writeResult } from "../media.js"
import { recordVideo, readVideo, shotSchema, UNSEEN } from "../video/run.js"
import { findFFmpeg, OWN_FFMPEG } from "./install.js"
import { ENCODE, ffmpeg, probe, withSlot } from "./run.js"
import { reservedName } from "../../reserved-folder.js"

// workflow_video_compose: one finished video made from videos already in the project (generated
// takes, the user's own footage) by NurelCode's FFmpeg: the clips (or parts of them) joined with cuts
// or crossfades, exact text drawn over it (a title, a price, a FOR SALE sign: words a video model
// cannot spell), faded in and out, its sound kept, muted, replaced or mixed with a sound file and
// brought to a standard loudness, and encoded for where it plays (web or godot). It is reviewed like
// a generated video: frames, its sound measured against its picture, and what the vision model saw,
// recorded under the task that made it for /screens.

export const COMPOSE_CLIPS = 12
const LIMIT = { clips: COMPOSE_CLIPS, texts: 12, seconds: 600 }
export const POSITIONS = ["top", "center", "bottom", "lower-third"]
export const SIZES = { small: 0.045, medium: 0.07, large: 0.11 }

/** The tool's description and arguments, shared by main's plugin and the coder's task tools. */
export function composeTool(z, { taskID = false } = {}) {
  return {
    description: "Make one finished video from videos in the project with NurelCode's FFmpeg (never ffmpeg of your own): join trimmed clips with cuts or crossfades, draw exact text over it (titles, prices, signs: words a video model misspells), fade in and out, keep, mute, replace or mix its sound with a sound file, and encode it for target web (an H.264 MP4 every browser plays) or godot (an Ogg Theora .ogv). Use it for deliberate cuts between separate shots, keeping the direction of travel across them and for every word that must read correctly. The review comes back with what the vision model saw on time-stamped frames, whether motion carries across each cut (a cut that reverses or jumps will jolt: replace that take or cut to another angle), and the sound measured against the picture; it shows in /screens.",
    args: {
      clips: z.array(z.object({
        file: z.string().max(1000).describe("A video in the project"),
        start: z.number().min(0).describe("Where to start in it, in seconds (default 0)").optional(),
        end: z.number().min(0.1).describe("Where to stop in it, in seconds (default its end)").optional(),
        patch: z.object({
          mask: z.string().min(1).max(1000).describe("Grayscale video aligned to the original clip. White applies the change, black protects the original, gray feathers the edges."),
          hue: z.number().min(-180).max(180).describe("Rotate hue in degrees inside the mask. Give hue or file.").optional(),
          file: z.string().min(1).max(1000).describe("A replacement video with the lettering or effect already positioned for each frame. Give file or hue.").optional(),
        }).describe("Local correction before retiming. Match the source dimensions, frame rate and duration. Reuse the same mask for revisions.").optional(),
        rate: z.number().min(0.5).max(2).describe("Playback speed after trimming, preserves pitch (default 1)").optional(),
      })).min(1).max(LIMIT.clips).describe("The clips, in order"),
      transition: z.enum(["cut", "crossfade"]).describe("Between clips: cut (default) or crossfade").optional(),
      transition_seconds: z.number().min(0.1).max(3).describe("A crossfade's length, default 0.5").optional(),
      text: z.array(z.object({
        text: z.string().min(1).max(200).describe("The words, exactly as they must read"),
        start: z.number().min(0).describe("When it appears, in seconds of the result (default 0)").optional(),
        end: z.number().min(0.1).describe("When it goes (default the end)").optional(),
        position: z.enum(POSITIONS).describe("top, center, bottom (default) or lower-third").optional(),
        size: z.enum(Object.keys(SIZES)).describe("small, medium (default) or large").optional(),
        color: z.string().regex(/^(#[0-9a-fA-F]{6}|[a-z]{3,20})$/).describe("#RRGGBB or a color name, default white").optional(),
        box: z.boolean().describe("A dark band behind it so it reads on any picture, default true").optional(),
        bold: z.boolean().describe("Bold, default true").optional(),
      })).max(LIMIT.texts).describe("Text drawn over the video").optional(),
      audio: z.object({
        mode: z.enum(["keep", "mute", "replace", "mix"]).describe("keep the clips' sound (default), mute it, replace it with file, or mix file under it"),
        file: z.string().max(1000).describe("A sound or video file in the project, for replace or mix").optional(),
        volume: z.number().min(0).max(2).describe("file's level in a mix, default 0.5").optional(),
      }).optional(),
      normalize: z.boolean().describe("Bring sound to -16 LUFS (default true). Set false to copy AAC on a single full-length web patch with original audio, no fades or speed changes.").optional(),
      fade_in: z.number().min(0).max(5).describe("Seconds to fade in from black and silence").optional(),
      fade_out: z.number().min(0).max(5).describe("Seconds to fade out to black and silence").optional(),
      size: z.string().regex(/^\d{2,4}x\d{2,4}$/).describe("Width x height of the result; clips are fitted inside with black bars (default the first clip's)").optional(),
      target: z.enum(Object.keys(ENCODE)).describe("web (default) or godot").optional(),
      output: z.string().max(1000).describe("Where to save it in the project: an .mp4 for web, .ogv for godot"),
      frames: z.number().int().min(2).max(8).describe("Frames to read back for review, default 4").optional(),
      ...(taskID ? { task_id: z.string().describe("The team task this video is for (task-…), if any").optional() } : {}),
    },
  }
}

/**
 * One workflow_video_compose call in directory (main's project, a coder's task worktree), recorded in
 * workspace's screenshots for agent. ready() is asked before the result is written into the
 * project. Resolves what the tool returns.
 */
export async function runCompose({ workspace, directory, args, context = {}, registry, agent = context.agent ?? null, native = false, machine, deadline = Infinity,
  ready = async () => {}, env = process.env, ffmpeg: find = findFFmpeg, find: blender, browser, continuous }) {
  const madeAt = Date.now()
  const found = await find({ env })
  if (!found) throw new Error(`FFmpeg is not set up here: the user adds it with nurelcode plugin add ffmpeg. ${OWN_FFMPEG}`)
  const plan = await planCompose(directory, args, found, context)
  // The continuity supervisor's word on each take used (src/continuity.js), its checks waited for.
  const { composeGate, continuityByShot, settled, videoReviewHolds } = await import("../../continuity.js")
  const test = /^test[-_.]/i.test(path.basename(args.output ?? ""))
  const takes = await takeIDs(workspace, plan.clips.flatMap((clip) => clip.patch?.file ? [clip.file, clip.patch.file] : [clip.file]), test)
  if (takes.length) context.metadata?.({ title: "Video: waiting for the continuity checks of its takes" })
  const gate = await composeGate(workspace, takes)
  if (gate.blocked.length) throw new Error(`Not composed: the continuity supervisor has open problems with takes it uses:\n${gate.blocked.map((line) => `- ${line}`).join("\n")}\nRecheck incomplete reviews with workflow_video_check. Repair major findings or ask the user to resolve them in /screens.`)
  const owner = await shotTask(workspace, { sessionID: context.sessionID, directory, taskID: args.task_id })
  const target = args.target ?? "web"
  const asked = await resultPath(directory, args.output, { extensions: [ENCODE[target].extension], name: `video-${Date.now()}-${randomUUID().slice(0, 8)}${ENCODE[target].extension}` })
  if (plan.clips.some((clip) => clip.patch) && plan.inputs.includes(asked.file)) throw new Error("Choose a new output path to keep the original clip and patch inputs editable")
  const staged = registry && !test
    ? await resultPath(directory, undefined, { extensions: [ENCODE[target].extension], name: `review-${randomUUID()}${ENCODE[target].extension}` })
    : asked
  context.metadata?.({ title: `Video: composing ${plan.clips.length} clip${plan.clips.length === 1 ? "" : "s"} (${plan.seconds.toFixed(1)} s)` })
  const timeoutMs = Math.max(120000, Math.ceil(plan.seconds * 20000))
  const made = await withSlot({ machine, label: `ffmpeg compose ${path.basename(asked.file)}`, workspace, deadline, context, timeoutMs }, async (scratch) => {
    if (plan.font) await copyFile(plan.font, path.join(scratch, "font.ttf"))
    await Promise.all(plan.texts.map((item, index) => writeFile(path.join(scratch, `text-${index}.txt`), item.text)))
    const encode = ENCODE[target]
    const out = path.join(scratch, `out${encode.extension}`)
    await ffmpeg(found, [...plan.inputs, "-filter_complex", plan.graph, "-map", "[vout]", ...(plan.copyAudio ? ["-map", "0:a:0", "-c:a", "copy"] : plan.sound ? ["-map", "[aout]", ...encode.audio] : ["-an"]), ...encode.video, ...encode.format, "-y", out],
      { cwd: scratch, timeoutMs: Math.max(1000, Math.min(timeoutMs, deadline - Date.now())), signal: context.abort }).catch((error) => {
      context.abort?.throwIfAborted()
      throw new Error(`FFmpeg could not compose the video: ${error.message}`)
    })
    await ready()
    await writeResult(staged.file, (temporary) => copyFile(out, temporary))
    // The gallery plays MP4: a Godot result gets an H.264 copy for it.
    if (target !== "godot") return { clip: staged.file }
    const preview = await resultPath(directory, undefined, { extensions: [".mp4"], name: `${path.basename(asked.file, encode.extension)}.preview.mp4` })
    await ffmpeg(found, ["-i", out, ...ENCODE.web.video, ...(plan.sound ? ENCODE.web.audio : ["-an"]), ...ENCODE.web.format, "-y", preview.file], { cwd: scratch, timeoutMs, signal: context.abort })
    return { clip: preview.file, preview: preview.relative }
  })
  const result = await probe(found, staged.file, { signal: context.abort })
  const sha256 = await fileHash(staged.file)
  const root = await realpath(directory)
  const summary = { file: asked.relative, target, ...(plan.copyAudio ? { audioCopied: true } : {}), seconds: result.seconds, size: result.video ? `${result.video.width}x${result.video.height}` : undefined, sound: Boolean(result.audio),
    clips: plan.clips.map((clip) => ({ file: clip.relative, start: clip.start, end: clip.end, ...(clip.rate === 1 ? {} : { rate: clip.rate }),
      ...(clip.patch ? { patch: { mask: path.relative(root, clip.patch.mask), ...(clip.patch.file ? { file: path.relative(root, clip.patch.file) } : { hue: clip.patch.hue }) } } : {}) })), ...(plan.texts.length ? { text: plan.texts.map((item) => item.text) } : {}),
    ...(made.preview ? { preview: made.preview } : {}) }
  // Every cut of the result, a second either side of it (a crossfade's middle for a crossfade).
  const cuts = plan.clips.slice(1).map((_, index) => plan.clips.slice(0, index + 1).reduce((sum, clip) => sum + clip.seconds, 0) - (plan.crossfade ? plan.fade * (index + 0.5) : 0))
  const joins = cuts.map((at, index) => ({ label: `cut ${index + 1} at ${at.toFixed(2)} s (${plan.clips[index].relative} into ${plan.clips[index + 1].relative})`,
    before: { file: made.clip, from: Math.max(0, at - 1), to: at }, after: { file: made.clip, from: at, to: Math.min(plan.seconds, at + 1) } }))
  const read = await readVideo({ workspace, file: made.clip, count: args.frames ?? 4, joins, context, machine, deadline, env, ffmpeg: find, find: blender, browser })
  const review = await recordVideo({ workspace, read, owner, context, deadline, agent, registry, native, clip: made.clip, env,
    what: `a video composed for a software project from ${plan.clips.length} clip${plan.clips.length === 1 ? "" : "s"}${plan.texts.length ? ` with the text ${plan.texts.map((item) => `"${item.text}" (${item.position}, ${item.start}-${item.end} s)`).join(", ")}` : ""}`
      + `${plan.sound ? `, its sound ${plan.audio.mode === "keep" ? "the clips' own" : plan.audio.mode === "replace" ? `replaced by ${plan.audio.relative}` : `the clips' own mixed with ${plan.audio.relative}`}` : ", without sound"}`,
    checks: continuous ? [continuous, "One continuous shot. Check subject identity and count, travel, physical contact, camera, action completion, sound and every join. Flag any jump, ghosting or flicker."] : ["Is every text fully inside the picture, spelled exactly as given, readable, and shown only when it should be?"],
    fields: { title: asked.relative, ...summary, takeIDs: takes, sha256, plan: { plan: `cut-${sha256.slice(0, 16)}` }, prompt: continuous ?? "Finished edit. Intentional cuts between separate shots are allowed.", ...(made.preview ? { mp4Sha256: await fileHash(made.clip) } : {}), madeBy: `workflow_video_compose (${found.label})`, madeAt, purpose: test ? "test" : "final" } })
  if (staged !== asked) {
    const id = review.frames?.shot
    if (id) await settled([id], Math.max(0, Math.min(180000, deadline - Date.now())), context.abort)
    context.abort?.throwIfAborted()
    const report = (await continuityByShot(workspace, { hashes: true })).get(id)
    const hold = (await videoReviewHolds(workspace)).get(sha256)
    if (report?.checked !== "checked" || !report.hashes?.includes(sha256) || hold)
      return { ...summary, ...review, file: staged.relative, status: "held", reason: hold?.reason ?? report?.why ?? "Visual review incomplete", next: "Resolve the review before exporting. The requested output was left untouched." }
    await ready()
    await writeResult(asked.file, async (temporary) => {
      await copyFile(staged.file, temporary)
      if (await fileHash(temporary) !== sha256) throw new Error("The cut changed during review")
      context.abort?.throwIfAborted()
    })
    await rm(staged.file, { force: true }).catch(() => {})
  }
  // A final cut is a decision: the takes it used become their shots' choices where none was made.
  if (!test && takes.length) {
    const { chooseUsed } = await import("../../storyboard.js")
    await chooseUsed(workspace, takes)
  }
  return { ...summary, madeBy: `NurelCode's compose with ${found.label}`, ...(gate.accepted.length ? { accepted: gate.accepted } : {}), ...review }
}

/**
 * What one compose call will do, checked before anything runs: { clips (with relative, start, end,
 * seconds, sound), texts, audio, seconds (the result's), sound (whether it has any), font, inputs (the
 * ffmpeg input arguments), graph (its filter graph, labelled [vout] and [aout]) }.
 */
export async function planCompose(directory, args, found, context = {}) {
  const root = await realpath(directory)
  if (!Array.isArray(args?.clips) || !args.clips.length || args.clips.length > LIMIT.clips) throw new Error(`clips is 1-${LIMIT.clips} videos in the project`)
  const clips = []
  for (const [index, clip] of args.clips.entries()) {
    const rate = clip?.rate === undefined ? 1 : clip.rate
    if (!Number.isFinite(rate) || rate < 0.5 || rate > 2) throw new Error(`clips[${index}].rate is 0.5-2`)
    const file = await projectFile(root, clip?.file, "video")
    const read = await probe(found, file, { signal: context.abort })
    if (!read.video) throw new Error(`${clip.file} has no video stream`)
    // A clip is as long as its picture: a sound track that runs on past it (a generated take's often
    // does, by a few frames) would leave a frozen frame at the cut.
    const length = read.video.seconds ?? read.seconds
    const start = clip.start ?? 0
    const end = Math.min(clip.end ?? length, length ?? Infinity)
    if (!(end - start >= 0.1)) throw new Error(`clips[${index}] (${clip.file}) runs ${start}-${end} s of a ${length} s video: give a start before its end, inside the video`)
    const patch = clip.patch === undefined ? undefined : await readPatch(root, clip.patch, read.video, length, found, context)
    const copyAAC = patch && read.audio?.codec === "aac" && start === 0 && end === length && rate === 1 && Math.abs(read.seconds - length) <= 0.05
    clips.push({ file, ...(patch ? { patch, copyAAC } : {}), relative: path.relative(root, file), start: round(start), end: round(end), rate, seconds: (end - start) / rate, sound: Boolean(read.audio), video: read.video })
  }
  const crossfade = args.transition === "crossfade" && clips.length > 1
  const fade = args.transition_seconds ?? 0.5
  if (crossfade && clips.some((clip) => clip.seconds <= fade + 0.05)) throw new Error(`A ${fade} s crossfade needs every clip longer than that; shorten transition_seconds or use cut`)
  if (crossfade && clips.slice(1, -1).some((clip) => clip.seconds < 2 * fade)) throw new Error("A middle clip needs room for both crossfades after playback speed is applied")
  const seconds = clips.reduce((sum, clip) => sum + clip.seconds, 0) - (crossfade ? fade * (clips.length - 1) : 0)
  if (seconds > LIMIT.seconds) throw new Error(`The result would run ${Math.round(seconds)} s; compose makes at most ${LIMIT.seconds} s`)
  const [width, height] = args.size ? args.size.split("x").map(Number) : [clips[0].video.width, clips[0].video.height]
  const W = width - width % 2
  const H = height - height % 2
  const fps = clips[0].video.fps && clips[0].video.fps <= 60 ? clips[0].video.fps : 24
  const audio = { mode: args.audio?.mode ?? "keep", volume: args.audio?.volume ?? 0.5 }
  if (!["keep", "mute", "replace", "mix"].includes(audio.mode)) throw new Error("audio.mode is keep, mute, replace or mix")
  if (["replace", "mix"].includes(audio.mode)) {
    if (!args.audio?.file) throw new Error(`audio.mode ${audio.mode} needs audio.file, a sound file in the project`)
    audio.file = await projectFile(root, args.audio.file, "sound")
    audio.relative = path.relative(root, audio.file)
    if (!(await probe(found, audio.file, { signal: context.abort })).audio) throw new Error(`${args.audio.file} has no sound`)
  }
  const sound = audio.mode === "replace" || audio.mode === "mix" || (audio.mode === "keep" && clips.some((clip) => clip.sound))
  const texts = (args.text ?? []).map((item, index) => {
    if (typeof item?.text !== "string" || !item.text.trim() || item.text.length > 200) throw new Error(`text[${index}].text is 1-200 characters`)
    const start = round(item.start ?? 0)
    const end = round(Math.min(item.end ?? seconds, seconds))
    if (!(end - start >= 0.2)) throw new Error(`text[${index}] ("${item.text}") shows ${start}-${end} s of a ${round(seconds)} s video: give a start before its end, inside the video`)
    const position = item.position ?? "bottom"
    const size = item.size ?? "medium"
    if (!POSITIONS.includes(position)) throw new Error(`text[${index}].position is ${POSITIONS.join(", ")}`)
    if (!Object.hasOwn(SIZES, size)) throw new Error(`text[${index}].size is ${Object.keys(SIZES).join(", ")}`)
    const color = item.color ?? "white"
    if (!/^(#[0-9a-fA-F]{6}|[a-z]{3,20})$/.test(color)) throw new Error(`text[${index}].color is #RRGGBB or a color name`)
    return { text: item.text, start, end, position, size, color, box: item.box ?? true, bold: item.bold ?? true }
  })
  const fadeIn = args.fade_in ?? 0
  const fadeOut = args.fade_out ?? 0
  if (fadeIn + fadeOut > seconds) throw new Error(`fade_in and fade_out together (${fadeIn + fadeOut} s) are longer than the video (${round(seconds)} s)`)
  // The clips' own sound is joined only when the result uses it: an unused chain is an error to FFmpeg.
  // A picture-only correction can preserve the original AAC packets exactly.
  const copyAudio = Boolean(clips.length === 1 && clips[0].copyAAC && audio.mode === "keep" && args.normalize === false
    && !fadeIn && !fadeOut && (args.target ?? "web") === "web")
  const clipSound = sound && !copyAudio && ["keep", "mix"].includes(audio.mode)
  const font = texts.length ? (texts.some((item) => item.bold) ? found.fonts?.bold : found.fonts?.regular) ?? found.fonts?.regular : undefined
  // The inputs: each clip cut to its part, then the sound file.
  const inputs = copyAudio ? ["-i", clips[0].file] : [...clips.flatMap((clip) => ["-ss", String(clip.start), "-t", String(round(clip.end - clip.start)), "-i", clip.file]), ...(audio.file ? ["-i", audio.file] : [])]
  const graph = []
  const extras = []
  for (const [index, clip] of clips.entries()) {
    const timing = clip.rate === 1 ? "" : `settb=AVTB,setpts=(PTS-STARTPTS)/${clip.rate},tpad=stop_mode=clone:stop_duration=1,trim=duration=${round(clip.seconds)},`
    const tempo = clip.rate === 1 ? "" : `atempo=${clip.rate},`
    const input = clip.patch ? patchGraph(graph, extras, clip, index, clips.length + Number(Boolean(audio.file))) : `[${index}:v]`
    graph.push(`${input}${timing}scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=${fps},format=yuv420p,settb=AVTB,setpts=PTS-STARTPTS[v${index}]`)
    if (clipSound) graph.push(clip.sound ? `[${index}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS,${tempo}apad,atrim=0:${round(clip.seconds)}[a${index}]`
      : `anullsrc=r=48000:cl=stereo,atrim=0:${round(clip.seconds)}[a${index}]`)
  }
  if (clips.length === 1) graph.push("[v0]null[vj]", ...(clipSound ? ["[a0]anull[aj]"] : []))
  else if (!crossfade) graph.push(`${clips.map((_, index) => `[v${index}]${clipSound ? `[a${index}]` : ""}`).join("")}concat=n=${clips.length}:v=1:a=${clipSound ? 1 : 0}[vj]${clipSound ? "[aj]" : ""}`)
  else {
    const state = { offset: 0, video: "v0", audio: "a0" }
    for (let index = 1; index < clips.length; index++) {
      state.offset += clips[index - 1].seconds - fade
      const last = index === clips.length - 1
      graph.push(`[${state.video}][v${index}]xfade=transition=fade:duration=${fade}:offset=${round(state.offset)}[${last ? "vj" : `vx${index}`}]`)
      if (clipSound) graph.push(`[${state.audio}][a${index}]acrossfade=d=${fade}[${last ? "aj" : `ax${index}`}]`)
      Object.assign(state, { video: `vx${index}`, audio: `ax${index}` })
    }
  }
  const draw = texts.map((item, index) => {
    const fontsize = Math.max(12, Math.round(H * SIZES[item.size]))
    const y = { top: `${Math.round(H * 0.08)}`, center: "(h-text_h)/2", bottom: `${Math.round(H * 0.9)}-text_h`, "lower-third": `${Math.round(H * 0.7)}` }[item.position]
    const ramp = Math.min(0.25, (item.end - item.start) / 4)
    return ["drawtext=" + [font ? "fontfile=font.ttf" : undefined, `textfile=text-${index}.txt`, "expansion=none", `fontcolor=${item.color.startsWith("#") ? `0x${item.color.slice(1)}` : item.color}`,
      `fontsize=${fontsize}`, "x=(w-text_w)/2", `y=${y}`, ...(item.box ? ["box=1", "boxcolor=black@0.5", `boxborderw=${Math.round(fontsize * 0.35)}`] : ["borderw=2", "bordercolor=black@0.7"]),
      `alpha='if(lt(t,${item.start + ramp}),(t-${item.start})/${ramp},if(gt(t,${item.end - ramp}),(${item.end}-t)/${ramp},1))'`, `enable='between(t,${item.start},${item.end})'`].filter(Boolean).join(":")]
  })
  const fades = [...(fadeIn ? [`fade=t=in:st=0:d=${fadeIn}`] : []), ...(fadeOut ? [`fade=t=out:st=${round(seconds - fadeOut)}:d=${fadeOut}`] : [])]
  graph.push(`[vj]${[...draw, ...fades, "format=yuv420p"].join(",")}[vout]`)
  if (sound && !copyAudio) {
    const total = round(seconds)
    const fileSound = (label) => `[${clips.length}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS${audio.mode === "mix" ? `,volume=${audio.volume}` : ""},apad,atrim=0:${total}[${label}]`
    const audioFades = [...(fadeIn ? [`afade=t=in:st=0:d=${fadeIn}`] : []), ...(fadeOut ? [`afade=t=out:st=${round(seconds - fadeOut)}:d=${fadeOut}`] : [])]
    const finish = [...audioFades, ...(args.normalize ?? true ? ["loudnorm=I=-16:TP=-1.5:LRA=11", "aresample=48000"] : [])]
    if (audio.mode === "replace") graph.push(fileSound("as"), `[as]${["anull", ...finish].join(",")}[aout]`)
    else if (audio.mode === "mix") graph.push(fileSound("as"), `[aj][as]amix=inputs=2:duration=first:normalize=0${finish.length ? `,${finish.join(",")}` : ""}[aout]`)
    else graph.push(`[aj]${["anull", ...finish].join(",")}[aout]`)
  }
  return { clips, texts, audio, seconds, sound, copyAudio, font, inputs: [...inputs, ...extras.flat()], graph: graph.join(";"), size: `${W}x${H}`, fps, crossfade, fade }
}

// All three layers share the source clock. Never stretch a short mask over a
// different shot or accept a free-form filter from a model.
async function readPatch(root, patch, video, seconds, found, context) {
  if (!patch || (patch.hue === undefined) === (patch.file === undefined)) throw new Error("A patch needs a mask and exactly one of hue or file")
  if (patch.hue !== undefined && (!Number.isFinite(patch.hue) || Math.abs(patch.hue) > 180)) throw new Error("patch.hue is -180 to 180 degrees")
  async function layer(name, kind) {
    const file = await projectFile(root, name, kind)
    if (!VIDEO_FILES.test(file)) throw new Error(`Choose a video for the ${kind}`)
    const read = await probe(found, file, { signal: context.abort })
    const duration = read.video?.seconds ?? read.seconds
    if (!video.fps || read.video?.fps !== video.fps || read.video.width !== video.width || read.video.height !== video.height
      || !(Math.abs(duration - seconds) < 0.5 / video.fps)) throw new Error(`The ${kind} must match the original clip's dimensions, frame rate and duration`)
    return file
  }
  return { mask: await layer(patch.mask, "mask"), ...(patch.file !== undefined ? { file: await layer(patch.file, "replacement") } : { hue: patch.hue }) }
}

function patchGraph(graph, extras, clip, index, first) {
  const input = (file) => {
    const stream = first + extras.length
    extras.push(["-ss", String(clip.start), "-t", String(round(clip.end - clip.start)), "-i", file])
    return `[${stream}:v]`
  }
  const mask = input(clip.patch.mask)
  // A millisecond mask clock and an MP4 clock round the same instant
  // differently. Align all layers before framesync or the last frame can drop.
  const clock = `setpts=PTS-STARTPTS,fps=${clip.video.fps}`
  const start = `[${index}:v]${clock}`
  if (clip.patch.file) graph.push(`${start}[base${index}]`, `${input(clip.patch.file)}${clock}[layer${index}]`)
  else graph.push(`${start},split=2[base${index}][paint${index}]`, `[paint${index}]hue=h=${clip.patch.hue}[layer${index}]`)
  graph.push(`${mask}format=gray,${clock}[mask${index}]`,
    `[layer${index}][mask${index}]alphamerge=shortest=1[overlay${index}]`,
    `[base${index}][overlay${index}]overlay=shortest=1[patched${index}]`)
  return `[patched${index}]`
}

// Existing renders and imported footage use the same review as a new take. Only
// gateway jobs have an analysis id. Never upload a local movie to invent one.
export function videoCheckTool(z, { taskID = false } = {}) {
  return {
    description: "Check an existing project video without regenerating it. Give the intended action, constraints and deliberate exceptions. Measures visible motion and sound, checks frames with available vision and returns timed findings. Compare with simulation for physical claims. Fix only the affected source or shot and check its replacement again.",
    args: {
      file: z.string().min(1).max(1000).describe("Project video, up to 600 seconds"),
      intent: z.string().min(1).max(2000).describe("Expected motion, contacts, appearance and allowed exceptions"),
      shot: shotSchema(z),
      ...(taskID ? { task_id: z.string().describe("The team task this video is for, if any").optional() } : {}),
    },
  }
}

export async function runVideoCheck({ workspace, directory, args, boundaries = [], context = {}, registry, agent = context.agent ?? null, native = false,
  machine, deadline = Infinity, ready = async () => {}, env = process.env, ffmpeg: find = findFFmpeg }) {
  if (!args?.intent?.trim() || args.intent.length > 2000) throw new Error("Give the intended motion and any deliberate exceptions")
  if (args.shot && (!args.shot.plan?.trim() || !args.shot.camera?.trim())) throw new Error("A planned check needs a plan and camera")
  const root = await realpath(directory)
  const file = await projectFile(root, args.file, "video")
  const relative = path.relative(root, file)
  if (!VIDEO_FILES.test(file) || (await stat(file)).size > 1024 ** 3) throw new Error("Choose a project video up to 1 GiB")
  const owner = await shotTask(workspace, { sessionID: context.sessionID, directory, taskID: args.task_id })
  context.abort?.throwIfAborted()
  const sha256 = await fileHash(file)
  const plan = args.shot ?? { plan: `check-${sha256.slice(0, 16)}` }
  const { continuityByShot, settled, videoReviewHolds } = await import("../../continuity.js")
  const prior = (await listShots(workspace)).find((shot) => shot.kind === "video" && shot.sha256 === sha256 && shot.prompt === args.intent
    && shot.task?.id === owner.task?.id && isDeepStrictEqual(shot.plan, plan))
  const previous = prior && (await continuityByShot(workspace)).get(prior.id)
  const reuse = previous && ["pending", "checked"].includes(previous.checked) && (!boundaries.length || prior.joinPicture && prior.cuts?.length === boundaries.length)
  const measure = async () => {
    const found = await find({ env })
    if (!found) throw new Error("Video measurement needs the FFmpeg plugin")
    const probed = await probe(found, file, { signal: context.abort })
    const seconds = probed.video?.seconds ?? probed.seconds
    if (!probed.video || !(seconds > 0 && seconds <= LIMIT.seconds)) throw new Error("Use a video with a known duration of up to 600 seconds")
    const joins = boundaries.map((at) => ({ label: `join at ${at} s`,
      before: { file, from: Math.max(0, at - 1), to: at }, after: { file, from: at, to: Math.min(seconds, at + 1) } }))
    const read = await readVideo({ workspace, file, count: 4, joins, context, machine, deadline, env, ffmpeg: async () => found })
    await ready()
    if (await fileHash(file) !== sha256) throw new Error("Video changed during measurement. Check the replacement.")
    return recordVideo({ workspace, read, owner, context, deadline, agent, registry, native, env, shot: args.shot,
      clip: /\.mp4$/i.test(file) ? file : undefined, what: `an existing video. Expected: ${args.intent}`,
      fields: { title: relative, file: relative, plan, prompt: args.intent, sha256, seconds, madeBy: "workflow_video_check" } })
  }
  const result = reuse ? { frames: { shot: prior.id, cite: `screens: ${prior.id}`, description: prior.description }, motion: prior.motionTable, reused: true } : await measure()
  const id = result.frames?.shot
  if (!id) return { file: relative, sha256, status: "unreviewed", ...result }
  await settled([id], Math.max(0, Math.min(120000, deadline - Date.now())), context.abort)
  const review = (await continuityByShot(workspace)).get(id)
  const hold = (await videoReviewHolds(workspace)).get(sha256)
  // A new intent can add evidence for identical bytes. Keep all open IDs for
  // resolution, grouping matching observations without weakening any hold.
  const findings = []
  for (const item of [...review?.findings.filter((entry) => entry.status === "open") ?? [], ...hold?.findings ?? []]) {
    if (findings.some((entry) => entry.id === item.id)) continue
    const same = findings.find((entry) => entry.kind === item.kind && entry.severity === item.severity &&
      entry.at === item.at && (entry.what === item.what || entry.shot !== item.shot && Number.isFinite(item.at)))
    if (same) (same.related ??= []).push(item)
    else findings.push({ ...item })
  }
  const repair = findings.some((item) => item.severity === "major")
  if (await fileHash(file) !== sha256) throw new Error("Video changed during review. Check the replacement.")
  return { ...result, file: relative, sha256, status: repair ? "repair" : review?.checked === "unreviewed" ? "unreviewed" : hold ? "pending" : review?.checked ?? "unreviewed", analysis: review?.analysis, findings, why: review?.why,
    next: repair ? "Repair the affected interval in the source. Render only what changed, then run workflow_video_check again with the same intent."
      : review?.checked !== "checked" ? "Visual evidence is incomplete. Do not claim a pass." : "Compare visible behavior with the simulation before making physical claims." }
}

// The video shots (takes) that made files: by content, else by the path they were written to. A Godot
// take is found by its .ogv and by the model's MP4 it keeps (mp4), which can be composed too.
async function takeIDs(workspace, files, test) {
  const shots = (await listShots(workspace)).filter((shot) => shot.kind === "video")
  const bySha = new Map(), byFile = new Map()
  shots.forEach((shot) => {
    for (const hash of [shot.sha256, shot.mp4Sha256]) if (hash && !bySha.has(hash)) bySha.set(hash, shot)
    for (const file of [shot.file, shot.mp4]) if (file && !byFile.has(file)) byFile.set(file, shot)
  })
  const { videoReviewHolds } = await import("../../continuity.js")
  const holds = await videoReviewHolds(workspace)
  const ids = new Set()
  for (const file of files) {
    const hash = await fileHash(file).catch(() => undefined)
    const relative = path.relative(await realpath(workspace), file)
    const prior = byFile.get(relative)
    if (!test && hash) {
      // A later continuity check can share the take's bytes. Keep the actual
      // Studio choice as well as the latest review for the final cut.
      const studio = shots.find((item) => item.sha256 === hash && ["produce", "finish"].includes(item.studioStage))
      if (studio) {
        const { readChoices } = await import("../../storyboard.js")
        const chosen = (await readChoices(workspace, studio.plan.plan)).shots[studio.plan.number]
        if (!chosen || chosen.auto || !shots.some((item) => item.id === chosen.id && item.sha256 === hash))
          throw new Error(`Choose the Studio take for shot ${studio.plan.number} of "${studio.plan.plan}" in /screens before the final cut. Use a test- output for a trial.`)
        ids.add(chosen.id)
      }
    }
    const shot = (hash && bySha.get(hash)) || (!prior?.sha256 && !prior?.mp4Sha256 ? prior : undefined)
    if (shot) ids.add(shot.id)
    for (const id of holds.get(hash)?.ids ?? []) ids.add(id)
  }
  return [...ids]
}

// A file inside root (not under .git or .nurel/team), by its real path.
async function projectFile(root, file, what) {
  if (typeof file !== "string" || !file || file.includes("\0")) throw new Error(`Give the ${what} as a file path in the project`)
  const found = await realpath(path.resolve(root, file)).catch(() => { throw new Error(`There is no ${what} ${file} in ${root}`) })
  if (found === root || !found.startsWith(`${root}${path.sep}`) || reservedName(path.relative(root, found).split(path.sep)[0], [".git"])) throw new Error(`The ${what} ${file} is outside the project (${root})`)
  if (!(await stat(found)).isFile()) throw new Error(`The ${what} ${file} is not a file`)
  return found
}

function round(value) {
  return Math.round(value * 1000) / 1000
}

export { UNSEEN }
