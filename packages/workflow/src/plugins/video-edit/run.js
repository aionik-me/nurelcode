import { createHash, randomUUID } from "node:crypto"
import { createReadStream, openAsBlob } from "node:fs"
import { realpath, stat } from "node:fs/promises"
import path from "node:path"
import { CONTROLS, MODES, editLimits } from "./limits.js"
import { upload } from "../../endpoints.js"
import { loadRegistry } from "../../registry.js"
import { shotTask } from "../../screenshots.js"
import { connectRole, runJob, status } from "../connect.js"
import { fileHash } from "../../video-use.js"
import { readImage, resultPath, writeResult } from "../media.js"
import { findFFmpeg } from "../ffmpeg/install.js"
import { defaultBrowser, isMP4, placement, readVideo, recordVideo, resolvedVideo, shotSchema } from "../video/run.js"
import { TARGETS, checkTarget, placeVideo, targetExtensions } from "../video/place.js"

// workflow_video_edit: one video in the project remade by the video-to-video model Nurel Connect serves
// as @video-edit, on the Nurel video contract
// (docs/superpowers/specs/2026-11-11-nurel-video-contract.md): the source goes to POST /v1/files once,
// streamed; POST /v1/videos/edits { model, prompt, video: { file_id }, mode, references, source_range?,
// control?, size?, seed? } starts the job, which GET /v1/videos/{id} reports and GET /v1/videos/{id}/content
// returns as an MP4. The result is written into the project and a few of its frames are read back and
// recorded as workflow_video's are.

const LIMIT = { seconds: 2400, maxSeconds: 7200, source: 1024 * 1024 * 1024, bytes: 1024 * 1024 * 1024 }
const SOURCES = { ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mkv": "video/x-matroska", ".m4v": "video/mp4" }

export function videoEditTool(z, { taskID = false, capabilities } = {}) {
  const limits = editLimits(capabilities)
  const range = limits.range ? ` Select ${limits.range} with start_seconds and seconds. Split longer sources into segments and verify each join.` : ""
  return {
    description: "Edit a project video through @video-edit. Use the active editor's modes and painted references. Verify motion, timing, framing and sound after editing." + range + " It waits while the model works (often tens of minutes), up to timeout_seconds. Give output, a path in your project, to put it where the project uses it; otherwise it goes to .nurel/artifacts. Give target for where it plays: web (an H.264 MP4 every browser plays, with NAME.poster.png beside it) or godot (an Ogg Theora .ogv). A few frames come back with what the vision model saw in them; they show under its task in /screens and go to its reviewer. Swapping a real person's likeness needs the user's explicit go-ahead in this conversation: the model cannot check identity or consent.",
    args: {
      shot: shotSchema(z),
      control: z.enum(CONTROLS).describe(`For edit mode only. Layout follows framing and motion. Depth uses spatial guidance. Current offer: ${limits.controls.join(", ") || "none confirmed"}. Check storyboard action studio for changes. Omit for the editor default.`).optional(),
      previs: z.boolean().describe("For edit mode with a rough animation as the motion guide, also save a sheet of the selected source segment in /screens and send it to the reviewer to compare timing, layout and camera movement. Requires FFmpeg.").optional(),
      source_video: z.string().min(1).max(1000).describe("The video in the project to remake (MP4, MOV, WebM, MKV), at most 1 GiB"),
      mode: z.enum(limits.modes.length ? limits.modes : Object.keys(MODES)).describe(limits.modes.map((mode) => `${mode}: ${MODES[mode]}`).join(", ")),
      prompt: z.string().min(1).max(32000).describe("What changes and how, and what stays as the source has it"),
      references: z.array(z.object({
        image: z.string().min(1).max(1000).describe("A painted frame of the result in the project (PNG, JPEG or WebP)"),
        frame_index: z.number().int().min(0).describe(limits.pins ? `Allowed source frame indices: ${limits.pins.join(", ")}` : "The source frame it shows, from 0").optional(),
      })).min(1).max(limits.count).describe(`Painted references, at most ${limits.count}`),
      start_seconds: z.number().min(0).describe("Where in the source to start, default its start").optional(),
      seconds: z.number().int().min(1).max(600).describe("How much of the source to remake, default all of it").optional(),
      size: z.string().regex(/^\d{2,4}x\d{2,4}$/).describe("Width x height of the result; the server's default when absent").optional(),
      seed: z.number().int().min(0).describe("Seed, for a repeatable result").optional(),
      target: z.enum(Object.keys(TARGETS)).describe(`What the project plays it in: web (${TARGETS.web}) or godot (${TARGETS.godot}); the model's MP4 as it is when absent`).optional(),
      output: z.string().max(1000).describe("Where to save it in the project: an .mp4 path, or .ogv for target godot").optional(),
      frames: z.number().int().min(2).max(8).describe("Frames to read back for review, default 4").optional(),
      timeout_seconds: z.number().int().min(60).max(LIMIT.maxSeconds).describe(`How long to wait for the model, default ${LIMIT.seconds}`).optional(),
      ...(taskID ? { task_id: z.string().describe("The team task this video is for (task-…), if any").optional() } : {}),
    },
  }
}

/**
 * One workflow_video_edit call in directory (main's project, a coder's task worktree), as runVideo runs
 * workflow_video: its frames recorded in workspace's screenshots for agent, ready() asked before the MP4
 * is written. Resolves what the tool returns.
 */
export async function runVideoEdit({ workspace, directory, args, segment, context = {}, registry, agent = context.agent ?? null, native = false, machine, deadline = Infinity,
  ready = async () => {}, env = process.env, transport = fetch, find, ffmpeg = findFFmpeg, browser = defaultBrowser, delayMs, maxDelayMs }) {
  if (typeof args?.prompt !== "string" || !args.prompt.trim() || args.prompt.length > 32000) throw new Error("prompt says what changes and what stays, in at most 32000 characters")
  if (!Object.hasOwn(MODES, args.mode)) throw new Error("mode is swap (recast people and characters) or edit (everything else)")
  if (args.previs !== undefined && typeof args.previs !== "boolean") throw new Error("previs is true or false")
  if (args.control !== undefined && (!CONTROLS.includes(args.control) || args.mode === "swap")) throw new Error("A layout or depth control needs edit mode")
  if (args.previs && args.mode !== "edit") throw new Error("A motion guide needs edit mode")
  const references = args.references
  if (!Array.isArray(references) || references.length < 1 || references.length > 4) throw new Error("references gives 1-4 painted frames of the result")
  for (const item of references) {
    if (typeof item?.image !== "string" || !item.image) throw new Error("Each reference names an image in the project")
    if (item.frame_index !== undefined && (!Number.isSafeInteger(item.frame_index) || item.frame_index < 0)) throw new Error("frame_index is a source frame, from 0")
  }
  if (args.start_seconds !== undefined && !(Number.isFinite(args.start_seconds) && args.start_seconds >= 0)) throw new Error("start_seconds is 0 or more")
  if (args.seconds !== undefined && (!Number.isSafeInteger(args.seconds) || args.seconds < 1 || args.seconds > 600)) throw new Error("seconds is 1-600")
  if (args.size !== undefined && !/^\d{2,4}x\d{2,4}$/.test(args.size)) throw new Error("size is WIDTHxHEIGHT in pixels, such as 1280x736")
  if (args.seed !== undefined && (!Number.isSafeInteger(args.seed) || args.seed < 0)) throw new Error("seed is a whole number from 0")
  const count = args.frames ?? 4
  const limit = args.timeout_seconds ?? LIMIT.seconds
  if (!Number.isSafeInteger(count) || count < 2 || count > 8) throw new Error("frames is 2-8")
  if (!Number.isSafeInteger(limit) || limit < 60 || limit > LIMIT.maxSeconds) throw new Error(`timeout_seconds is 60-${LIMIT.maxSeconds}`)
  // Before anything is sent, so a wrong task id, output, source or image costs nothing.
  const owner = await shotTask(workspace, { sessionID: context.sessionID, directory, taskID: args.task_id })
  await checkTarget(args.target, { env, ffmpeg, ...(find ? { find } : {}) })
  const stem = `video-edit-${Date.now()}-${randomUUID().slice(0, 8)}`
  const asked = await resultPath(directory, args.output, { extensions: targetExtensions(args.target), name: `${stem}${targetExtensions(args.target)[0]}` })
  const made = await resultPath(directory, undefined, { extensions: [".mp4"], name: `${stem}.model.mp4` })
  if (args.shot && (!args.shot.plan?.trim() || !args.shot.camera?.trim())) throw new Error("A planned edit needs a plan and camera")
  const source = await sourceVideo(directory, args.source_video)
  if (args.previs && asked.file === source.file) throw new Error("Choose a different output to keep the original motion guide editable")
  const painted = await Promise.all(references.map(async (item) => ({ read: await readImage(directory, item.image), frame_index: item.frame_index })))
  const role = await connectRole(await loadRegistry(registry, workspace), "video-edit", { env, transport, signal: context.abort, recheck: true, requireFresh: args.control !== undefined })
  if (role.missing) throw new Error(`Nothing remakes videos now. ${role.missing} Tell the user; NurelCode uses @video-edit as soon as the gateway lists it.`)
  if (args.control && !editLimits(role.capabilities).controls.includes(args.control))
    throw new Error(`@video-edit did not confirm ${args.control} control. Check workflow_storyboard action studio before retrying.`)
  if (role.capabilities) await validateEdit(role.capabilities, args, source, painted, ffmpeg, env, context.abort)
  const guide = args.previs ? await motionGuide(source, args, context, env, ffmpeg) : undefined
  if (args.shot?.number) {
    const { storyShot } = await import("../../storyboard.js")
    const planned = await storyShot(workspace, args.shot.plan, args.shot.number)
    const shot = planned?.shot
    if (segment && (!shot?.motion || role.serves !== segment.engine)) throw new Error("The approved guide or editor changed during production")
    if (shot?.studio) throw new Error("Use workflow_storyboard action studio for this 3D shot")
    if (shot?.motion) {
      if (shot.motion.control !== args.control) throw new Error("Use the approved motion control from workflow_storyboard action prepare")
      if (!guide) throw new Error("Use the approved motion guide with previs true for this shot")
      const rangeMatches = segment
        ? segment.preview === shot.preview?.id && segment.start >= 0 && segment.end <= shot.seconds
          && args.start_seconds === (shot.motion.start_seconds ?? 0) + segment.start && args.seconds === segment.end - segment.start
        : shot.motion.start_seconds === args.start_seconds && args.seconds === (shot.motion.start_seconds === undefined ? undefined : shot.seconds)
      if (Math.abs(guide.seconds - (segment ? args.seconds : shot.seconds)) > 1 / (role.capabilities?.fps || 24) + 0.001)
        throw new Error("The guide duration differs from the planned shot. Select the planned range or correct the storyboard before generating.")
      const { previewState } = await import("../video/preview.js")
      if (!rangeMatches
        || shot.camera !== args.shot.camera || source.sha256 !== shot.preview?.source || (await previewState(workspace, shot)).status !== "approved")
        throw new Error("This shot needs its approved motion guide and range. Use workflow_storyboard action preview, ask the user to approve it in /screens, then use action prepare.")
      guide.preview = shot.preview.id
    }
  }
  const label = `Nurel Connect's @video-edit on ${role.name}${role.serves ? ` (answers with ${role.serves})` : ""}`
  const limitMs = Math.min(limit * 1000, deadline - Date.now())
  if (limitMs < 1000) throw new Error("Not asked: the task's time is up")
  const started = Date.now()
  context.metadata?.({ title: `Video edit: sending ${source.relative} (${Math.round(source.bytes / 1024 / 1024)} MB) to ${role.name}` })
  const form = new FormData()
  form.append("purpose", "video_source")
  form.append("file", await openAsBlob(source.file, { type: source.type }), path.basename(source.file))
  const uploaded = await upload(role.provider, "files", form, env, limitMs, transport, "video-edit", context.abort)
  if (typeof uploaded?.id !== "string" || !/^[\w.-]{1,128}$/.test(uploaded.id)) throw new Error(`The gateway took the source without a usable file id (it answered ${JSON.stringify(uploaded).slice(0, 200)})`)
  const range = args.start_seconds !== undefined || args.seconds !== undefined
    ? { source_range: { ...(args.start_seconds !== undefined ? { start_seconds: args.start_seconds } : {}), ...(args.seconds !== undefined ? { seconds: String(args.seconds) } : {}) } } : {}
  const guidance = args.control ? { control: args.control } : {}
  const body = { model: "@video-edit", prompt: args.prompt, video: { file_id: uploaded.id }, mode: args.mode, ...guidance,
    references: painted.map(({ read, frame_index }) => ({ image: { image_url: `data:${read.type.mime};base64,${read.bytes.toString("base64")}` }, ...(frame_index !== undefined ? { frame_index } : {}) })),
    ...range, ...(args.size ? { size: args.size } : {}), ...(args.seed !== undefined ? { seed: args.seed } : {}) }
  context.metadata?.({ title: `Video edit: asking ${label}` })
  // The upload's id is new each time; the source's content names the request, so asked again (after a
  // restart, or an answer lost on the way) it goes with the same key and the gateway answers with the
  // job it already has.
  const identity = { ...body, video: { sha256: source.sha256 } }
  const job = await writeResult(made.file, (temporary) => runJob({ provider: role.provider, route: "videos/edits", jobs: "videos", file: temporary, env, transport, agent: "video-edit", signal: context.abort, body, workspace, identity,
    limitMs: Math.max(1000, limitMs - (Date.now() - started)), maxBytes: LIMIT.bytes, what: "video edit job", ...(delayMs ? { delayMs } : {}), ...(maxDelayMs ? { maxDelayMs } : {}),
    progress: (current) => {
      if (args.control && current.resolved?.control !== undefined && current.resolved.control !== args.control)
        throw new Error(`Video edit ${current.id} did not honor ${args.control} guidance. No output was placed.`)
      context.metadata?.({ title: `Video edit: ${status(current)} (${current.id})` })
    } }))
  const resolved = resolvedVideo(job.job, args)
  const details = { ...resolved.fields, ...guidance, ...range }
  const mp4 = await isMP4(made.file)
  const placed = await placeVideo({ made, asked, mute: args.audio === false, directory, target: args.target, context, workspace, machine, deadline, env, ffmpeg, ...(find ? { find } : {}),
    ready: () => ready().catch((error) => { throw new Error(`${error.message}; the video edit job ${job.id} finished but nothing was written`) }) })
  context.metadata?.({ title: `Video edit: reading ${count} frames of ${placed.file}` })
  const read = mp4 ? await readVideo({ workspace, file: placed.clip, count, guide, context, machine, deadline, env, ffmpeg, find, browser }) : { error: "it is not an MP4 file" }
  const sha256 = await fileHash(path.join(directory, placed.file))
  const review = await recordVideo({ workspace, read, owner, context, deadline, agent, registry, native, clip: placed.clip, env, shot: args.shot,
    gateway: { provider: role.provider, job: job.id, transport, agent: "video-edit" },
    what: `a video remade from ${source.relative} (${args.mode}${args.control ? `, ${args.control} guidance` : ""}) with this instruction: "${(args.intent ?? args.prompt).slice(0, 2000)}"`,
    checks: ["Allow the requested changes. Check subject identity, camera, timing and contact throughout the edit."],
    fields: { title: placed.file, file: placed.file, ...placement(placed, args.target), source: source.relative, ...(guide ? { sourceSha256: source.sha256 } : {}), mode: args.mode, ...details, prompt: (args.intent ?? args.prompt).slice(0, 4000),
      plan: args.shot ?? { plan: `edit-${sha256.slice(0, 16)}` }, sha256, ...(placed.mp4 ? { mp4Sha256: await fileHash(placed.clip) } : {}),
      references: painted.map(({ read: image, frame_index }) => ({ image: image.relative, ...(frame_index !== undefined ? { frame_index } : {}) })),
      job: job.id, madeBy: label } })
  return { file: placed.file, ...placement(placed, args.target), bytes: job.bytes, source: source.relative, mode: args.mode, ...details, ...(resolved.note ? { note: resolved.note } : {}), madeBy: label, upload: uploaded.id, job: { id: job.id, seconds: Math.round((Date.now() - started) / 100) / 10 },
    ...(mp4 ? placed.warning ? { warning: placed.warning } : {} : { warning: "The file the gateway sent does not start like an MP4; check it before using it." }),
    ...review, ...(guide && !review.previs ? { previs: { error: "No matching output sheet. Check the guide and the result manually." } } : {}) }
}

async function motionGuide(source, args, context, env, ffmpeg) {
  const { ffmpegSheet } = await import("../ffmpeg/motion.js")
  const from = args.start_seconds ?? 0
  const sheet = await ffmpegSheet({ file: source.file, from, to: args.seconds ? from + args.seconds : undefined, relative: true, context, env, ffmpeg })
  if (!sheet?.picture) throw new Error(`Cannot review this motion guide before uploading. ${sheet?.error ?? "Install FFmpeg with nurelcode plugin add ffmpeg."}`)
  if (args.seconds && args.seconds > sheet.seconds + 0.05) throw new Error("The selected motion guide extends beyond the source video")
  return { ...sheet, from }
}

// Use the current account's offer before uploading. Never trim a user's clip to
// fit an engine or substitute a different edit mode without instructions.
async function validateEdit(offer, args, source, painted, ffmpeg, env, signal) {
  const limits = editLimits(offer)
  if (!limits.modes.includes(args.mode)) throw new Error(`@video-edit does not offer ${args.mode}. Available modes: ${limits.modes.join(", ") || "none"}`)
  const input = offer.inputs?.source
  const extension = path.extname(source.file).toLowerCase().slice(1)
  if (Array.isArray(input?.formats) && !input.formats.includes(extension)) throw new Error(`@video-edit takes ${input.formats.join(", ")} source files`)
  if (source.bytes > input?.max_bytes) throw new Error(`@video-edit accepts sources up to ${input.max_bytes} bytes. Export a smaller source first.`)
  if (painted.length > limits.count) throw new Error(`@video-edit takes at most ${limits.count} reference images`)
  for (const item of painted) {
    if (item.read.bytes.length > offer.inputs?.references?.image_max_bytes) throw new Error("Reference image exceeds the editor's byte limit")
    if (item.frame_index === undefined && offer.inputs?.references?.unpinned === false) throw new Error("The editor requires frame_index on each reference")
    if (item.frame_index !== undefined && limits.pins && !limits.pins.includes(item.frame_index)) throw new Error(`@video-edit allows frame_index ${limits.pins.join(", ")} only`)
  }
  if (args.size && offer.size) {
    const [w, h] = args.size.split("x").map(Number)
    const size = offer.size
    if (size.alignment && (w % size.alignment || h % size.alignment) || Number.isFinite(size.max_area) && w * h > size.max_area
      || Math.min(w, h) < size.min_dimension || Math.max(w, h) > size.max_dimension) throw new Error("This editor cannot use that size. Use its default fit or an allowed resolution.")
  }
  if (!limits.range) return
  const found = await ffmpeg({ env })
  if (!found && args.previs) throw new Error("Install FFmpeg with nurelcode plugin add ffmpeg to compare a motion guide")
  const { probe } = await import("../ffmpeg/run.js")
  const read = found && await probe(found, source.file, { signal })
  const duration = read?.video?.seconds ?? read?.seconds
  const available = duration - (args.start_seconds ?? 0)
  if (args.seconds !== undefined && args.seconds > available + 0.5 / offer.fps) throw new Error("The selected edit extends beyond the available source video")
  const frames = Math.round((args.seconds ?? available) * offer.fps)
  if (!Number.isFinite(frames) || frames < offer.frames.min || frames > offer.frames.max) {
    throw new Error(`@video-edit needs ${limits.range}. Select an available segment with start_seconds and seconds before uploading. Split longer edits and verify the joins.`)
  }
}

// The source video in directory: a file inside it with a video extension, at most LIMIT.source bytes.
async function sourceVideo(directory, file) {
  const root = await realpath(directory)
  const found = await realpath(path.resolve(root, file)).catch(() => { throw new Error(`There is no video ${file} in ${root}`) })
  const relative = path.relative(root, found)
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`The video ${file} is outside the project (${root})`)
  const type = SOURCES[path.extname(found).toLowerCase()]
  if (!type) throw new Error(`The source must be a video (${Object.keys(SOURCES).join(", ")}); ${file} is not`)
  const info = await stat(found)
  if (!info.isFile() || info.size > LIMIT.source) throw new Error(`The video ${file} must be a file of at most 1 GiB`)
  const sha256 = createHash("sha256")
  for await (const chunk of createReadStream(found)) sha256.update(chunk)
  return { file: found, type, bytes: info.size, relative: path.relative(root, found), sha256: sha256.digest("hex") }
}
