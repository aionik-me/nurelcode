import { acceptsShot, adapterNotes, adapterPlan, adapterPrompt, adapterReport, adapterRequest, supportsAdapters, usesAdapterCatalog } from "./adapters.js"
export { chooseLoras, LORA_TRIGGERS } from "./adapters.js"
import { direction, sceneOf } from "./direction.js"
import { randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import { copyFile, open, realpath, stat, writeFile } from "node:fs/promises"
import http from "node:http"
import path from "node:path"
import { loadRegistry } from "../../registry.js"
import { readShot, shotTask } from "../../screenshots.js"
import { withTimeout } from "../../timeout-signal.js"
import { fileHash } from "../../video-use.js"
import { videoFrames } from "../blender/run.js"
import { cachedMedia, connectRole, runJob, status } from "../connect.js"
import { findFFmpeg } from "../ffmpeg/install.js"
import { ffmpegFrames, soundReport } from "../ffmpeg/run.js"
import { readImage, recordMedia, resultPath, writeResult } from "../media.js"
import { TARGETS, checkTarget, placeVideo, targetExtensions } from "./place.js"

// workflow_video: one short video from a prompt (and optionally a reference image) made by the video
// model Nurel Connect serves as @video, on the contract that follows OpenAI's Videos API:
//   POST /v1/videos { model, prompt, seconds, size?, preset?, seed?, input_reference? } -> { id, status }
//   GET /v1/videos/{id} -> its status and progress; GET /v1/videos/{id}/content -> the MP4
// The MP4 goes where the caller asks in its project or task worktree (else its .nurel/artifacts).
// A few frames are read from it for review, by NurelCode's FFmpeg when it is set up, else Blender's
// own, else the browser NurelCode uses; with none there are no frames. With FFmpeg its sound is
// measured against its picture too (../ffmpeg/run.js soundReport), and the vision model judges both.
// Frames are recorded as a shot of kind "video" under the task that made it, for /screens and that
// task's reviewer, with the SHA-256 of the file written, so the gallery can tell which video the
// project holds (src/video-use.js).

const LIMIT = { seconds: 900, bytes: 512 * 1024 * 1024 }
export const UNSEEN = "Nothing here reads images, so nobody looked at these frames. Judge the video by other means, and say that its look was not checked."

export const PRESETS = ["draft", "standard", "high", "final"]

export function shotSchema(z) {
  return z.object({
    plan: z.string().min(1).max(80).describe("The film this take belongs to (\"biplane ad\"), the same for all its shots and new for each film: its continuity bible (subjects, direction, look) is that film's alone"),
    number: z.number().int().min(1).max(99).describe("Its shot number in that plan; a shot of a storyboard (workflow_storyboard) starts from its frames").optional(),
    camera: z.string().min(1).max(200).describe("The one thing the camera does: \"static\" (a locked tripod shot), or one move (\"slow push-in\", \"pan left to right\")"),
    scene: z.string().min(1).max(1200).describe("Stable subjects, surroundings, spatial relationships, light and lens across this take. Storyboard cast and style are included automatically.").optional(),
    ends_on: z.string().min(1).max(400).describe("What the last frame shows, so the next shot can start from it").optional(),
  }).describe("The shot this take is, as an editor plans it: shown in /screens with its takes, and checked by the review").optional()
}

/**
 * The tool's description and arguments, shared by main's plugin and the coder's task tools.
 * capabilities: what the gateway says its @video model takes (cachedCapabilities), told to the agent
 * with the model's own prompt guide.
 */
export function videoTool(z, { taskID = false, capabilities } = {}) {
  return {
    description: "Make a video (MP4) with sound from a prompt, optionally starting from an image in the project, with the video model Nurel Connect serves as @video (never a script or video API of your own). Each take has its own timeout_seconds. Continuous projects use FFmpeg and resume with the same request. "
      + "Takes without output go to .nurel/artifacts; give output (a path in your project) only for the one the project uses, and never overwrite it with every take. target web makes it an H.264 MP4 every browser plays with a poster frame beside it (NAME.poster.png); godot an Ogg Theora .ogv, the only video Godot 4 plays. "
      + "What video models do badly, and what to do instead: they misspell words, so never ask for text in the picture (signs, titles, prices): leave a plain space and draw the words with workflow_video_compose, or make the still with exact text first (workflow_image) and give it as input_reference; "
      + "they ignore negations (\"no zoom\", \"no people\" do nothing, or invite them), so describe only what is there (\"a static shot from a tripod\"); for a fixed layout make the still first and animate it with input_reference. "
      + "Related cutscenes share one storyboard even across separate single-take files. Main plans and reviews them with workflow_storyboard before generation. For precise motion or recurring subjects, ask Main for the approved guide and edit instructions before generating. Keep the shared shot.plan and distinct shot.number. "
      + "For a single uninterrupted action use continuity high, seconds and one brief. Keep a held result in review. For a sequence with deliberate cuts plan shots, one camera move per take (a static tripod shot, a slow push-in), its end frame described too, and deliberate cuts between angles, joined with workflow_video_compose; keep the direction of travel the same across cuts (a plane flying left to right keeps doing so), and restate the subject in full in each take. Describe the sound in sound, matching what moves on screen (an engine idling while the propeller turns), or the model makes up its own; give speech as quoted words with who says them (the review checks whose lips move). Try with preset draft, then keep one with standard or final; when two or three takes miss the same thing, change the approach instead of the seed. "
      + "For a planned sequence give each take its shot (plan, number, camera, ends_on): a continuity supervisor checks each take in the background against the plan's bible (its subjects as earlier takes showed them, their direction of travel, the light) and its findings reach you as a note on your next message; a final compose does not pass an open major finding or an unreviewed take until resolved in /screens. Make one take of a shot; takes 2 only for the one or two shots the film hangs on, and only while the review works (an unreviewed pick is blind). "
      + "The review comes back with what the vision model saw on a sheet of time-stamped frames (including motion that is physically wrong: things moving backwards, jumping, changing shape), how motion carries across any cut, and the sound measured against the picture; it shows under its task in /screens and goes to its reviewer. Read it before using the video, and redo a take it finds broken."
      + modelNotes(capabilities),
    args: {
      prompt: z.string().min(1).max(32000).describe("Required for generation. Omit when using the returned retry_key.").optional(),
      intent: z.string().min(1).max(2000).describe("The user’s visual and sound requirements for review, in their own words. Exclude your optional staging choices.").optional(),
      retry_key: z.string().regex(/^[a-f0-9]{64}$/).describe("Copy the held retry template and edit only redo.prompt. Restores the original settings.").optional(),
      sound: z.string().min(1).max(1000).describe("What is heard, in step with what is seen (\"the radial engine idles with a steady deep rumble; wind in the grass\"), or \"silence\". Speech: quote the exact words, say who says them and that the others stay silent with lips closed (\"the co-driver reads aloud, fast: 'Left four, over crest'; the driver stays silent, lips pressed together\"); speech without quoted words comes out as made-up words, often from every mouth in the picture").optional(),
      preset: z.enum(PRESETS).describe("draft (fastest, small: for trying a prompt), standard (the default), high where offered or final (largest, slowest)").optional(),
      continuity: z.enum(["standard", "high"]).describe("Create an editable continuous shot. High favors short connected takes. Use the same settings to resume, review or revise.").optional(),
      quality: z.enum(PRESETS).describe("Project quality, equivalent to preset.").optional(),
      audio: z.boolean().describe("Require generated sound or mute the assembled video.").optional(),
      project: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).describe("Stable video project name. Omit to derive one from the brief.").optional(),
      controls: z.object({ sampler: z.string().max(60).optional(), decoder: z.string().max(60).optional(), latent_upscale: z.number().int().positive().optional() }).describe("Only use values listed for this engine. Omit for the server defaults.").optional(),
      beats: z.array(z.object({ at: z.number().min(0), action: z.string().min(1).max(200) })).min(1).max(12).describe("Continuous action from 0 seconds. Describe changes, travel direction and camera timing. Use storyboard beats instead for approved motion.").optional(),
      redo: z.object({ start: z.number().min(0), end: z.number().positive(), prompt: z.string().min(1).max(32000) }).describe("Replace whole segments between these seconds. Keep the original prompt and settings and put the new direction here.").optional(),
      seconds: z.number().min(0.5).max(60).describe("Length in seconds; absent lets the model choose").optional(),
      size: z.string().regex(/^\d{2,4}x\d{2,4}$/).describe("Width x height in pixels; absent: the preset's").optional(),
      seed: z.number().int().min(0).max(2 ** 32 - 1).describe("The same seed and prompt make the same video again").optional(),
      input_reference: z.string().max(1000).describe("An image in the project (PNG, JPEG or WebP) the video starts from, as its first frame").optional(),
      last_frame: z.string().max(1000).describe("An image in the project the video ends on: with a first frame (input_reference or continue_from) both ends are pinned, the controlled way to get a subject's position, direction and framing right. The same still at both ends holds a locked shot; two stills ask for the one move between them. Only the ends are pinned: the middle is reviewed").optional(),
      first_frame_mode: z.enum(["cover", "stretch"]).describe("How a first frame of another shape fits: cover (scaled to fill, centre-cropped) or stretch").optional(),
      references: z.array(z.string().max(1000)).min(1).max(9).describe("Clean pictures in the project of the subject alone (not a whole scene), to keep its look across shots; never with first or last frames").optional(),
      motion_mask: z.object({
        regions: z.array(z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), width: z.number().min(0).max(1), height: z.number().min(0).max(1) })).min(1).max(8)
          .describe("Where things may move, as fractions of the picture (0-1 from the top left); everything else is kept from the first frame"),
        feather: z.number().min(0).max(0.5).describe("Edge softness as a fraction of the shorter image side").optional(),
      }).describe("Use only with a locked camera and local motion. A moving camera needs the whole frame free. Frozen edges split moving backgrounds and people crossing the mask").optional(),
      engine: z.string().max(60).describe("Which of @video's engines renders it (model notes below); absent, the gateway routes: a last frame or references go to the one that takes them, the rest to the first").optional(),
      shot: shotSchema(z),
      lora_intent: z.string().min(1).max(80).describe("One exact intent from this gateway’s video LoRAs when the brief calls for it. Omit for ordinary shots. Use loras instead to name an adapter. Explicit-only adapters require a direct user request.").optional(),
      loras: z.array(z.object({ name: z.string().min(1).max(80), weight: z.number().min(0).max(4).optional() })).max(4)
        .describe("LoRAs the gateway lists for @video, by name (its capabilities: modelNotes below); a static shot from an image gets the still-camera one when there is one").optional(),
      takes: z.number().int().min(1).max(3).describe("Make this many takes at once, each with its own seed, and keep the one the continuity supervisor finds the fewest problems in (it goes to output); the others stay in .nurel/artifacts. Default 1").optional(),
      variation_of: z.string().max(1000).describe("An earlier take in the project (made by @video today) to make again with what you change here, keeping the rest").optional(),
      continue_from: z.string().max(1000).describe("A video in the project this take starts from: its last frame becomes this one's first frame, and the cut between them is checked. The model sees only that still, so motion restarts: the camera's speed and direction and the subject's momentum do not carry over, and a continuous move will jolt at the cut. Use it for a deliberate cut or a new shot from the same place; describe the subject and look in full again (\"the olive-drab biplane with two stacked cream wings\", not \"the same plane\"), and the same direction of travel").optional(),
      target: z.enum(Object.keys(TARGETS)).describe(`What the project plays it in: web (${TARGETS.web}) or godot (${TARGETS.godot}); the model's MP4 as it is when absent`).optional(),
      output: z.string().max(1000).describe("Where to save it in the project: an .mp4 path, or .ogv for target godot").optional(),
      frames: z.number().int().min(2).max(8).describe("Frames to read back for review, default 4").optional(),
      timeout_seconds: z.number().int().min(30).max(3600).describe("How long to wait for the model, default 900").optional(),
      ...(taskID ? { task_id: z.string().describe("The team task this video is for (task-…), if any").optional() } : {}),
    },
  }
}

// What the agent is told about the model answering @video now, from its capabilities: each engine's
// lengths, sizes, presets, inputs and sound, how a request is routed between them, and their prompt
// guides. Nothing without them.
export function modelNotes(capabilities) {
  if (!capabilities || typeof capabilities !== "object") return ""
  const engines = capabilities.engines ?? [capabilities]
  const one = (engine) => {
    const seconds = engine.seconds ?? {}
    const size = engine.size ?? {}
    const presets = Object.entries(engine.presets ?? {}).filter(([, preset]) => typeof preset?.size === "string").map(([name, preset]) => `${name} ${preset.size}`)
    const inputs = [engine.inputs?.first_frame && (engine.inputs.first_frame_required ? "required first frame" : "first frame"), engine.inputs?.last_frame && "last frame", engine.inputs?.references && "reference pictures"].filter(Boolean)
    return [Number.isFinite(seconds.min) && Number.isFinite(seconds.max) && `${seconds.min}-${seconds.max} s${Number.isFinite(seconds.fps) ? ` at ${seconds.fps} fps` : ""}`,
      Array.isArray(size.max_area) && `up to ${size.max_area.join("x")}${Number.isFinite(size.multiple_of) ? `, sides multiples of ${size.multiple_of}` : ""}`,
      presets.length && `presets ${presets.join(", ")}`, inputs.length && `takes ${inputs.join(", ")}`,
      engine.inputs?.first_frame === false && "no reference image",
      adapterNotes(engine),
      ...["sampler", "decoder", "latent_upscale"].map((key) => {
        const control = engine.controls?.[key]
        return Array.isArray(control?.values) && !control.fixed && `${key} ${control.values.join("/").slice(0, 120)} ${String(control.note ?? "").slice(0, 140)}`.trim()
      }),
      typeof engine.audio === "string" && `sound: ${engine.audio}`].filter(Boolean).join("; ")
  }
  const said = engines.map((engine) => `${String(engine.model ?? "a video model").slice(0, 60)} (${one(engine)})`).join("; and ")
  const routing = engines.length > 1 && engines.some((engine) => engine.inputs?.first_frame_required)
    ? " Text-only shots skip engines that require an image. Use a first frame for image-to-video. The gateway selects a compatible engine in the user's order."
    : engines.length > 1 ? " A take with last_frame or references goes to the first engine that takes them, any other to the first, unless engine names one; the order is the user's (nurelcode connect roles set video ENGINE,ENGINE), and @video does not read the prompt, so leave engine out unless the user asks for one or the guide on choosing an engine says to." : ""
  // The gateway's advice on choosing between the engines this key can use (engine_guide).
  const choosing = engines.length > 1 && typeof capabilities.gateway?.engine_guide === "string" && capabilities.gateway.engine_guide.trim() ? ` Choosing an engine: ${capabilities.gateway.engine_guide.trim().slice(0, 1200)}` : ""
  const guides = engines.map((engine) => typeof engine.prompt_guide === "string" ? `${engines.length > 1 ? `For ${engine.model}: ` : ""}${engine.prompt_guide.trim().slice(0, engines.length > 1 ? 1200 : 2000)}` : "").filter(Boolean).join(" ")
  return ` @video is ${said} now.${routing}${choosing} A length or size ${engines.length > 1 ? "an engine" : "it"} cannot make is changed to the nearest it can, and the result says so.`
    + (guides ? ` How to write its prompt: ${guides}` : "")
}

/**
 * The capabilities the gateway listed for role (video, video-edit) when this process last read its
 * connect document or the cache beside registry (src/nurel-connect.js useConnectCache), without asking
 * the gateway. Undefined when none are known.
 */
export async function cachedCapabilities(registry, workspace, role = "video", env = process.env) {
  return (await cachedMedia(registry, workspace, [role], env))[role]
}

/**
 * One workflow_video call in directory (main's project, a coder's task worktree), its frames recorded in
 * workspace's screenshots. agent is who it is recorded for; native says the caller's own model reads
 * images, so it reads the frames itself. ready() is asked once the job is done, right before the MP4
 * is written, and refuses when the caller may no longer write there (a coder's task that stopped
 * accepting edits while the model worked): nothing is written then. find (Blender) and browser (a
 * browser for viewApp) say where frames can come from; tests give stand-ins. Resolves what the tool returns.
 */
export async function runVideo(options) {
  if (options.args?.retry_key !== undefined) {
    const { restoreRevision } = await import("./production.js")
    options = { ...options, compactRetry: true, args: await restoreRevision(options) }
  }
  if (options.args?.intent !== undefined && (typeof options.args.intent !== "string" || !options.args.intent.trim() || options.args.intent.length > 2000))
    throw new Error("Give the user’s video requirements in intent, up to 2000 characters")
  // The sound field explicitly suggests "silence". It agrees with audio=false.
  if (options.args?.audio === false && typeof options.args.sound === "string" && /^silence[.]?$/i.test(options.args.sound.trim()))
    options = { ...options, args: { ...options.args, sound: undefined } }
  const count = options.args?.takes ?? 1
  if (!Number.isSafeInteger(count) || count < 1 || count > 3) throw new Error("takes is 1-3")
  const boarded = await fromStoryboard(options)
  const args = boarded.args
  options = { ...options, scene: boarded.scene }
  if (projectRequest(args)) {
    const { produce } = await import("./production.js")
    // Keep the original brief for recovery, but remove superseded sound before
    // camera instructions and timed beats move it into the middle of a segment.
    const visualPrompt = args.sound && !boarded.motion && typeof args.prompt === "string" ? withoutSound(args.prompt) : args.prompt
    return produce({ ...options, args, visualPrompt, motion: boarded.motion }, runTake)
  }
  const made = await (count === 1 ? runTake : (given) => bestOf(given, count))({ ...options, args: boarded.args })
  return boarded.note ? { ...made, storyboard: boarded.note } : made
}

function withoutSound(prompt) {
  return prompt.trim().replace(/\sSound:\s*[^.!?\n]+[.!?]?$/i, "")
}

function projectRequest(args) {
  return args.seconds >= 15 || [args.continuity, args.quality, args.audio, args.project, args.redo, args.beats].some((value) => value !== undefined)
}

// A shot of a plan with a storyboard (src/storyboard.js) starts from its frames: its first frame as
// input_reference and, on an engine in @video's order that pins one, its last frame as last_frame,
// for its length when none is given. A take given its own pictures keeps them. { args, note? }
async function fromStoryboard({ workspace, directory, args, registry, env = process.env, transport = fetch }) {
  // The storyboard and its stills are main's project's; a coder's take in its worktree goes without.
  if (!args?.shot?.plan || !Number.isSafeInteger(args.shot.number)) return { args }
  const { readStoryboard, storyShot } = await import("../../storyboard.js")
  const found = await storyShot(workspace, args.shot.plan, args.shot.number)
  if (found?.shot.studio) throw new Error("Use workflow_storyboard action studio for this 3D shot")
  if (!found?.shot.motion && path.resolve(directory ?? workspace) !== path.resolve(workspace)) return { args }
  if (!found) return (await readStoryboard(workspace, args.shot.plan)) ? { args, note: `Shot ${args.shot.number} is not in the storyboard of "${args.shot.plan}", so it starts from words alone: add it with workflow_storyboard to keep its cast and story.` } : { args }
  const scene = sceneOf(found.board, found.shot)
  if (found.shot.motion && projectRequest(args)) {
    const shot = found.shot
    const { previewState } = await import("./preview.js")
    if (path.resolve(directory) !== path.resolve(workspace) || (await previewState(workspace, shot)).status !== "approved")
      throw new Error("Use the approved motion guide in the storyboard workspace. Preview it and obtain approval in /screens first.")
    if (args.seconds !== undefined && args.seconds !== shot.seconds || args.shot.camera !== shot.camera)
      throw new Error("Use the approved storyboard camera and duration")
    if (!shot.frames.start || args.input_reference && args.input_reference !== shot.frames.start || args.continue_from || args.references || args.last_frame || args.engine || args.controls || args.loras || args.lora_intent !== undefined || args.preset || args.quality)
      throw new Error("A guided project uses the storyboard start frame and the editor quality. Omit engine, preset, quality and extra conditioning.")
    return { scene, args: { ...args, seconds: shot.seconds, input_reference: shot.frames.start }, motion: { ...shot.motion, preview: shot.preview.id } }
  }
  if (found.shot.motion) throw new Error(`Shot ${args.shot.number} has a motion guide. Use workflow_storyboard action prepare for this shot, then workflow_video_edit to keep its timing.`)
  // A storyboard drawn from words alone is a draft: its cast would drift on video as it does in its frames.
  const { draftReason } = await import("../../storyboard.js")
  const draft = draftReason(found.board)
  if (draft) throw new Error(`Not made: the storyboard of "${args.shot.plan}" is a draft, which cannot go to video: ${draft}. Tell the user; give frames that show the cast (workflow_storyboard plan with start_frame and end_frame), or draw them again once the image model takes reference pictures.`)
  if (!found.shot.frames.start) return { scene, args, note: `Shot ${args.shot.number}'s storyboard frames are not drawn yet (workflow_storyboard action draw), so this take starts from words alone.` }
  if ([args.input_reference, args.continue_from, args.references, args.last_frame].some((item) => item !== undefined)) return { scene, args, note: `This take uses the pictures it was given, not shot ${args.shot.number}'s storyboard frames.` }
  // The key's engine order as the take will find it: it may have changed in another process.
  const capabilities = registry ? (await connectRole(await loadRegistry(registry, workspace), "video", { env, transport, recheck: true, requireFresh: usesAdapterCatalog(args) }).catch(() => undefined))?.capabilities : undefined
  const engines = capabilities?.engines ?? (capabilities?.model ? [capabilities] : [])
  if (!capabilities) return { scene, args, note: `NurelCode could not read what @video takes now, so this take starts from words alone, not shot ${args.shot.number}'s storyboard frames.` }
  const usable = engines.filter((item) => (args.engine ? item.model === args.engine : !capabilities.order || capabilities.order.includes(item.model))
    && supportsAdapters(args, item, true))
  const size = (file) => stat(path.join(workspace, file)).then((info) => info.size, () => Infinity)
  const first = await size(found.shot.frames.start)
  const end = found.shot.frames.end ? await size(found.shot.frames.end) : undefined
  const shot = { ...args, seconds: args.seconds ?? found.shot.seconds }
  const accepts = (item, last_frame) => acceptsShot({ ...shot, last_frame }, item, true, projectRequest(shot),
    { frame: Math.max(first, last_frame ? end : 0), limit: capabilities.limits?.image_max_bytes })
  // Try every enabled pinner before falling back to a start frame alone.
  const pinner = usable.find((item) => item.inputs?.last_frame === true)
  const pins = Boolean(pinner)
  const ending = found.shot.frames.end && usable.some((item) => accepts(item, found.shot.frames.end)) ? found.shot.frames.end : undefined
  if (!ending && !usable.some((item) => accepts(item))) {
    if (adapterRequest(args)) throw new Error("No compatible adapter for the storyboard start frame")
    return { scene, args, note: `No enabled engine accepts shot ${args.shot.number}'s first frame with these settings, so this take starts from words alone.` }
  }
  const unused = found.shot.frames.end && !ending ? ` Its last frame was not used: ${pins ? `${pinner.model ?? "the engine that pins one"} does not take it or this first frame (too large)` : "no engine in @video's order pins one (the user adds one with nurelcode connect roles set video ENGINE,ENGINE)"}.` : ""
  return { scene, args: { ...args, input_reference: found.shot.frames.start, ...(ending ? { last_frame: ending } : {}), ...(args.seconds === undefined && found.shot.seconds ? { seconds: found.shot.seconds } : {}) },
    note: `Started from shot ${args.shot.number}'s storyboard first frame (${found.shot.frames.start})${ending ? ` and pinned to its last frame (${ending})` : ""}.${unused}` }
}

export function rankTakes(made, reviews) {
  const scored = made.map((take) => {
    if (take.error) return { take, note: `failed: ${take.error}` }
    if (take.adapter_mismatch) return { take, note: "The rendered engine or adapters differ from the request. Inspect the take in /screens." }
    const review = reviews.get(take.frames?.shot)
    const findings = review?.findings.filter((finding) => finding.status === "open") ?? []
    return { take, findings, unreviewed: review?.checked !== "checked", major: findings.filter((finding) => finding.severity === "major").length }
  })
  // A timeout or missing review is not a clean take. No number of minor
  // imperfections outweighs a problem that blocks final composition.
  const best = scored.filter((item) => !item.note).toSorted((a, b) => Number(a.unreviewed) - Number(b.unreviewed)
    || (a.unreviewed ? 0 : a.major - b.major || a.findings.length - b.findings.length))[0]
  return { best, scored }
}

// takes: several takes of one shot at once, each with its own seed, the one with the fewest open
// continuity problems kept (copied to output); the rest stay in .nurel/artifacts.
async function bestOf(options, count) {
  const { output, takes: _takes, ...rest } = options.args
  // Before any take is paid for, so an output no take could be kept at costs nothing.
  const kept = output === undefined ? undefined : await resultPath(options.directory, output, { extensions: targetExtensions(rest.target), name: "take.mp4" })
  // Without a seed, the takes' base seed is kept with what was asked (src/media-journal.js) until every
  // take is collected: the same call asked again after a restart mid-wait sends the same seeds, so each
  // take's own key collects the job the gateway already has instead of paying for a new one.
  const { jobDone, jobKey, requestHash } = await import("../../media-journal.js")
  const unseeded = requestHash("videos/takes", { ...rest, count })
  const base = Number.isSafeInteger(rest.seed) ? rest.seed : Number.parseInt((await jobKey(options.workspace, unseeded)).key.slice(0, 8), 16) % 2 ** 31
  const request = randomUUID().slice(0, 8)
  const made = await Promise.all(Array.from({ length: count }, (_, index) => runTake({ ...options, batch: { request, take: "ABC"[index] }, args: { ...rest, seed: (base + index * 7919) % 2 ** 32 } }).catch((error) => ({ error: error.message }))))
  if (!Number.isSafeInteger(rest.seed) && made.every((take) => !take.error)) await jobDone(options.workspace, unseeded)
  const { continuityByShot, settled } = await import("../../continuity.js")
  const ids = made.map((take) => take.frames?.shot).filter(Boolean)
  await settled(ids)
  const reviews = await continuityByShot(options.workspace)
  const { best, scored } = rankTakes(made, reviews)
  if (!best && made.some((take) => take.adapter_mismatch))
    throw new Error("No take matched the requested engine and adapters. Check the gateway and inspect the renders in /screens.")
  if (!best) throw new Error(`None of the ${count} takes was made: ${scored.map((item) => item.note).join("; ")}`)
  // The kept take copied to where the project uses it.
  const placed = kept ? await writeResult(kept.file, (temporary) => copyFile(path.join(kept.root, best.take.file), temporary)).then(() => kept.relative) : undefined
  return { ...best.take, ...(placed ? { file: placed, chosen_from: best.take.file } : {}),
    takes: scored.map((item) => ({ ...(item.take.file ? { file: item.take.file, seed: item.take.seed } : {}), ...(item.note ? { note: item.note } : {}),
      ...(item.findings ? { open_findings: item.findings.length, major: item.major } : {}), ...(item.unreviewed ? { unreviewed: true } : {}),
      ...(item === best ? { chosen: true } : {}) })),
    ...(best.unreviewed ? { warning: "Nothing could review these takes, so the first was kept as a draft. Its continuity and physics are unchecked." }
      : best.major ? { warning: "The best reviewed take still has open major findings. Resolve them before using this draft." } : {}) }
}

async function runTake({ workspace, directory, args, context = {}, registry, agent = context.agent ?? null, native = false, machine, deadline = Infinity,
  ready = async () => {}, env = process.env, transport = fetch, find, ffmpeg = findFFmpeg, browser = defaultBrowser, delayMs, maxDelayMs, batch, projectRole, projectAdapters, scene }) {
  // When the take was asked for, and which call and take of it: the gallery orders and groups by these.
  const madeAt = Date.now()
  if (typeof args?.prompt !== "string" || !args.prompt.trim() || args.prompt.length > 32000) throw new Error("prompt says what the video shows, in at most 32000 characters")
  if (args.sound !== undefined && (typeof args.sound !== "string" || !args.sound.trim() || args.sound.length > 1000)) throw new Error("sound says what is heard, in at most 1000 characters")
  if (args.continue_from !== undefined && args.input_reference !== undefined) throw new Error("Give input_reference or continue_from, not both: continue_from starts from the last frame of that video")
  if (args.shot !== undefined && (typeof args.shot?.camera !== "string" || !args.shot.camera.trim())) throw new Error("shot.camera says what the camera does: \"static\" or one move")
  if (args.shot !== undefined && (typeof args.shot?.plan !== "string" || !args.shot.plan.trim())) throw new Error("shot.plan names the film this take belongs to (\"hydrofoil race\"), the same for all its shots and new for each film: takes without one would share one continuity bible with every other film in the project")
  if (args.references !== undefined && [args.input_reference, args.continue_from, args.last_frame].some((item) => item !== undefined))
    throw new Error("Give references or pinned frames (input_reference, continue_from, last_frame), not both: the model takes one or the other")
  if (args.last_frame !== undefined && args.input_reference === undefined && args.continue_from === undefined) throw new Error("last_frame pins the end of a take that starts from a first frame: give input_reference or continue_from too")
  if (args.motion_mask && args.shot?.camera && !/^(static|fixed|locked(?:[ -]off)?|stationary|tripod)(?: camera| shot)?$/i.test(args.shot.camera.trim()))
    throw new Error("motion_mask freezes pixels outside its regions. Omit it for a moving camera, or set shot.camera to static for a locked view with localized motion.")
  if (args.motion_mask !== undefined && args.input_reference === undefined && args.continue_from === undefined) throw new Error("motion_mask keeps parts of a first frame still: give input_reference or continue_from too")
  const count = args.frames ?? 4
  const limit = args.timeout_seconds ?? LIMIT.seconds
  if (args.seconds !== undefined && (!Number.isFinite(args.seconds) || args.seconds < 0.5 || args.seconds > 60)) throw new Error("seconds is 0.5-60")
  if (args.size !== undefined && !/^\d{2,4}x\d{2,4}$/.test(args.size)) throw new Error("size is WIDTHxHEIGHT in pixels, such as 960x544")
  if (args.preset !== undefined && !PRESETS.includes(args.preset)) throw new Error(`preset is ${PRESETS.join(", ")}`)
  if (args.seed !== undefined && (!Number.isSafeInteger(args.seed) || args.seed < 0 || args.seed > 2 ** 32 - 1)) throw new Error("seed is a whole number from 0")
  if (!Number.isSafeInteger(count) || count < 2 || count > 8) throw new Error("frames is 2-8")
  if (!Number.isSafeInteger(limit) || limit < 30 || limit > 3600) throw new Error("timeout_seconds is 30-3600")
  // Before the model is asked, so a wrong task id, output, target or image costs nothing.
  const owner = await shotTask(workspace, { sessionID: context.sessionID, directory, taskID: args.task_id })
  await checkTarget(args.target, { env, ffmpeg, ...(find ? { find } : {}) })
  const stem = `video-${Date.now()}-${randomUUID().slice(0, 8)}`
  const asked = await resultPath(directory, args.output, { extensions: targetExtensions(args.target), name: `${stem}${targetExtensions(args.target)[0]}` })
  // The model's MP4 first goes to .nurel/artifacts; placeVideo puts it where target wants it.
  const made = await resultPath(directory, undefined, { extensions: [".mp4"], name: `${stem}.model.mp4` })
  // A take made by @video today goes on from its last frame on the gateway, exactly and without FFmpeg.
  const chained = args.continue_from !== undefined && !args.localContinuation ? await gatewayTake(workspace, directory, args.continue_from) : undefined
  const reference = args.continue_from !== undefined && !chained ? await lastFrame({ directory, file: args.continue_from, stem, context, env, ffmpeg })
    : args.input_reference === undefined ? undefined : await readImage(directory, args.input_reference)
  const variation = args.variation_of === undefined ? undefined : await gatewayTake(workspace, directory, args.variation_of)
  if (args.variation_of !== undefined && !variation) throw new Error(`Not asked: ${args.variation_of} is not a take @video made in the last day (the gateway keeps a job for 24 h); give its settings and seed instead`)
  const role = projectRole ?? await connectRole(await loadRegistry(registry, workspace), "video", { env, transport, recheck: true, requireFresh: usesAdapterCatalog(args), signal: context.abort })
  if (role.missing) throw new Error(`Nothing makes videos now. ${role.missing} Tell the user; NurelCode uses @video as soon as the gateway lists it.`)
  const capabilities = role.capabilities ?? {}
  // The engine this take runs on: the one asked for, else the one the gateway routes it to, the first in
  // the key's order (capabilities.order) that takes the task. An order is exact: "@video" never goes to
  // an engine outside it.
  const engines = capabilities.engines ?? (capabilities.model ? [capabilities] : [])
  const routable = capabilities.order ? engines.filter((item) => capabilities.order.includes(item.model)) : engines
  const takes = { last_frame: (item) => item.inputs?.last_frame === true, references: (item) => Boolean(item.inputs?.references) }
  const task = args.last_frame !== undefined ? "last_frame" : args.references !== undefined ? "references" : undefined
  const fromImage = Boolean(reference || chained)
  const ending = args.last_frame === undefined ? undefined : await readImage(directory, args.last_frame)
  const pictures = args.references === undefined ? [] : await Promise.all(args.references.map((file) => readImage(directory, file)))
  const images = { frame: Math.max(reference?.bytes.length ?? 0, ending?.bytes.length ?? 0),
    reference: Math.max(0, ...pictures.map((item) => item.bytes.length)), limit: capabilities.limits?.image_max_bytes }
  const candidates = task ? routable.filter(takes[task]) : routable
  const eligible = candidates.filter((item) => acceptsShot(args, item, fromImage, false, images))
  // Keep a candidate for the specific validation error when no engine fits.
  const engine = args.engine !== undefined ? engines.find((item) => item.model === args.engine)
    : eligible.find((item) => supportsAdapters(args, item, fromImage)) ?? eligible[0] ?? candidates[0]
  if (args.engine !== undefined && !engine) throw new Error(`Not asked: @video has no engine ${args.engine}; it has ${engines.map((item) => item.model).join(", ") || "none listed"}`)
  if (task && engines.length && !engine) throw new Error(outOfOrder(capabilities, engines.find(takes[task]), task === "last_frame" ? "pins a last frame" : "takes reference pictures"))
  for (const [key, value] of Object.entries(args.controls ?? {})) {
    const control = engine?.controls?.[key]
    if (!["sampler", "decoder", "latent_upscale"].includes(key) || control?.fixed || !Array.isArray(control?.values) || !control.values.includes(value))
      throw new Error(`Unsupported video control ${key}. Use the values advertised by this engine.`)
  }
  if (args.preset === "high" && !engine?.presets?.high) throw new Error("This video engine does not advertise high quality")
  const largest = (pictures.length ? engine?.inputs?.references?.image_max_bytes : undefined) ?? engine?.limits?.image_max_bytes ?? capabilities.limits?.image_max_bytes
  for (const image of [ending, ...pictures].filter(Boolean)) if (Number.isFinite(largest) && image.bytes.length > largest)
    throw new Error(`Not asked: ${image.relative} is ${byteSize(image.bytes.length)}, and the model takes images up to ${byteSize(largest)}; make it smaller first`)
  if (adapterRequest(args) && !engine) throw new Error("No enabled engine for this LoRA")
  if (!engine && engines.length && !routable.length) throw new Error("No available engine in the enabled @video order. Check nurelcode connect roles.")
  if (!engine && routable.length && !eligible.length) throw new Error("No enabled engine supports the shot inputs. Check whether a first frame is required.")
  const selected = engine ?? capabilities
  if (adapterRequest(args) && task && !takes[task](selected)) throw new Error("This adapter engine cannot take the supplied conditioning")
  // A continuation has a first frame even if the project started from text.
  // An empty plan must stay empty for the entire shot.
  const plan = projectAdapters ?? adapterPlan(args, selected, fromImage)
  const loras = plan.map(({ name, weight }) => ({ name, weight }))
  if (engine && !acceptsShot(args, engine, fromImage)) throw new Error("This video engine cannot make the requested shot. Check its first frame, duration, size and controls.")
  const model = args.engine ?? (plan.length ? selected.model : "@video")
  const brief = !projectRole && (scene || args.shot?.scene)
    ? direction({ ...args, prompt: args.sound ? withoutSound(args.prompt) : args.prompt }, { start: 0, end: args.seconds },
      { scene, format: (engine ?? capabilities).prompt_format, conditioned: Boolean(reference || chained) })
    : args.prompt
  const prompt = adapterPrompt(brief, plan)
  if (fromImage && selected.inputs?.first_frame === false) throw new Error(`Not asked: ${selected.model ?? "the model behind @video"} does not start from an image; leave input_reference or continue_from out`)
  const most = selected.limits?.image_max_bytes ?? capabilities.limits?.image_max_bytes
  if (reference && Number.isFinite(most) && reference.bytes.length > most)
    throw new Error(`Not asked: ${reference.relative} is ${byteSize(reference.bytes.length)}, and the model takes images up to ${byteSize(most)}; make it smaller first`)
  // Absent, the length is the engine's choice when it can make one (auto), else its default (fasth3:
  // 5.17 s, its shortest), else 4 s; the size is the preset's. The engine is the one this take goes to:
  // a take with a last frame goes to fasth3, which takes no "auto". A gateway that publishes the order
  // reads "auto" on "@video" as the default of whichever engine runs it, one fallen back to included.
  const lengths = (engine ?? capabilities).seconds
  const seconds = args.seconds !== undefined ? String(args.seconds) : lengths?.auto || (model === "@video" && capabilities.order) ? "auto"
    : lengths?.default !== undefined && lengths.default !== "auto" ? String(lengths.default) : Number.isFinite(lengths?.min) && lengths.min > 4 ? String(lengths.min) : "4"
  const label = `Nurel Connect's @video on ${role.name}${role.serves ? ` (answers with ${role.serves})` : ""}`
  // A coder's task deadline bounds the wait too.
  const limitMs = Math.min(limit * 1000, deadline - Date.now())
  if (limitMs < 1000) throw new Error("Not asked: the task's time is up")
  context.metadata?.({ title: `Video: asking ${label}` })
  // The structured sound direction takes precedence over an appended Sound section.
  const directed = args.sound ? `${withoutSound(prompt)} Sound: ${args.sound.trim()}` : prompt
  if (directed.length > 32768) throw new Error("Shorten the shot direction and sound to fit the gateway prompt limit")
  const body = { ...(args.controls ? { extra_body: args.controls } : {}), model, prompt: directed, seconds, ...(args.size ? { size: args.size } : {}), ...(args.preset ? { preset: args.preset } : {}), ...(args.seed !== undefined ? { seed: args.seed } : {}),
    ...(chained ? { first_frame: { video_id: chained.id, at: "last" } } : reference ? { input_reference: reference.bytes.toString("base64") } : {}),
    ...(variation ? { variation_of: { id: variation.id } } : {}), ...(loras.length ? { loras } : {}),
    ...(ending ? { last_frame: ending.bytes.toString("base64") } : {}), ...(args.first_frame_mode ? { first_frame_mode: args.first_frame_mode } : {}),
    ...(pictures.length ? { references: { images: pictures.map((image) => image.bytes.toString("base64")) } } : {}),
    ...(args.motion_mask ? { motion_mask: motionMask(args, selected, capabilities.gateway) } : {}) }
  // Keep revisions in the local retry identity. Only the logical names and
  // weights belong in the wire request to the gateway.
  const job = await writeResult(made.file, (temporary) => runJob({ provider: role.provider, route: "videos", file: temporary, env, transport, agent: "video", signal: context.abort, workspace,
    body, identity: plan.some((item) => item.revision) ? { body, plan } : body,
    limitMs, maxBytes: LIMIT.bytes, what: "video job", ...(delayMs ? { delayMs } : {}), ...(maxDelayMs ? { maxDelayMs } : {}),
    progress: (current) => context.metadata?.({ title: `Video: ${status(current)} (${current.id})` }) }))
  const mp4 = await isMP4(made.file)
  const resolved = resolvedVideo(job.job, args)
  const placed = await placeVideo({ made, asked, mute: args.audio === false, directory, target: args.target, context, workspace, machine, deadline, env, ffmpeg, ...(find ? { find } : {}),
    // Refused, the model's MP4 stays where it was saved, named; nothing goes into the caller's folder and
    // no take is recorded under a task that no longer accepts work.
    ready: () => ready().catch((error) => { throw new Error(`${error.message}; the video job ${job.id} finished and its MP4 is kept at ${made.relative}, but nothing was placed or recorded`) }) })
  const sha256 = await fileHash(path.join(directory, placed.file)).catch(() => undefined)
  // A Godot take's model MP4 stays in .nurel/artifacts and can be composed itself: compose finds the
  // take (and its continuity checks) by that file's content too.
  const mp4Sha256 = placed.mp4 ? await fileHash(path.join(directory, placed.mp4)).catch(() => undefined) : undefined
  context.metadata?.({ title: `Video: reading ${count} frames of ${placed.file}` })
  // A take that goes on from another is checked across that cut too.
  const joins = args.continue_from ? [{ label: `the cut from ${args.continue_from} into this take`, before: { file: path.join(await realpath(directory), args.continue_from) }, after: { file: placed.clip, from: 0, to: 1 } }] : []
  const read = mp4 ? await readVideo({ workspace, file: placed.clip, count, joins, context, machine, deadline, env, ffmpeg, find, browser,
    gateway: { provider: role.provider, id: job.id, transport, seconds: job.job?.resolved?.seconds } }) : { error: "it is not an MP4 file" }
  // What the gateway warns about the job (a negation its model ignores, text it cannot draw) and what
  // it changed of what was asked, said to the agent.
  const warned = gatewayWarnings([job.created?.warnings, job.job?.warnings])
  const adjustments = (Array.isArray(job.job?.adjustments) ? job.job.adjustments : []).filter((item) => typeof item === "string" && item.trim()).map((item) => item.slice(0, 300)).slice(0, 10)
  const adapters = adapterReport(loras, job.job?.resolved?.loras, warned, { model, engine: job.job?.model })
  const review = await recordVideo({ workspace, read, owner, context, deadline, agent, registry, native, clip: placed.clip, env,
    gateway: role.provider?.kind === "nurel" ? { provider: role.provider, job: job.id, transport } : undefined, sound: args.sound, shot: args.shot,
    what: `a video generated for a software project from the prompt: "${(args.intent ?? args.prompt).slice(0, 2000)}"`,
    fields: { title: placed.file, file: placed.file, ...(args.input_reference ? { inputReference: args.input_reference } : {}), ...(job.job?.resolved?.postprocess?.motion_mask?.applied ? { masked: true } : {}), ...placement(placed, args.target), prompt: (args.intent ?? args.prompt).slice(0, 4000), ...(args.sound ? { sound: args.sound.slice(0, 1000) } : {}),
      ...(args.shot ? { plan: args.shot } : {}), ...adapters, ...(warned.length ? { warnings: warned } : {}), ...(adjustments.length ? { adjustments } : {}),
      ...(args.continue_from ? { continues: args.continue_from } : {}), ...(variation ? { variationOf: args.variation_of } : {}), ...(args.last_frame ? { endsOn: args.last_frame } : {}),
      ...(args.references ? { references: args.references } : {}),
      ...resolved.fields, ...(sha256 ? { sha256 } : {}), ...(mp4Sha256 ? { mp4Sha256 } : {}), job: job.id, madeBy: label, madeAt, ...(batch ?? {}), ...(purposeOf(args.output) ? { purpose: purposeOf(args.output) } : {}) } })
  const silent = args.audio !== false && !args.sound && selected.audio ? "No sound was described, so the model made up its own, which may not fit what is seen: describe it in sound." : undefined
  return { file: placed.file, ...placement(placed, args.target), bytes: job.bytes, ...resolved.fields, ...(resolved.note ? { note: resolved.note } : {}), madeBy: label, job: { id: job.id, seconds: job.seconds },
    ...(args.continue_from ? { continues: args.continue_from, from: chained ? "the take's last frame on the gateway" : "its last frame, taken here" } : {}), ...(variation ? { variation_of: args.variation_of } : {}),
    ...adapters, ...(adjustments.length ? { adjustments } : {}),
    ...(typeof job.job?.model === "string" ? { rendered_by: renderedBy(job.job) } : {}),
    ...(job.job?.resolved?.postprocess?.motion_mask ? { motion_mask: job.job.resolved.postprocess.motion_mask } : {}),
    ...(warned.length || silent ? { gateway_warnings: [...warned, ...(silent ? [silent] : [])] } : {}),
    ...(mp4 ? placed.warning ? { warning: placed.warning } : {} : { warning: "The file the gateway sent does not start like an MP4; check it before using it." }),
    ...review }
}

// The tool takes normalized rectangles. Some Connect gateways advertise
// abbreviated rectangle fields and a feather radius in output pixels.
function motionMask(args, engine, gateway) {
  const mask = args.motion_mask
  const contract = typeof engine.motion_mask === "string" ? engine.motion_mask : gateway?.motion_mask
  const compact = typeof contract === "string" && /"w"\s*,\s*"h"/.test(contract)
  const regions = mask.regions.map(({ x, y, width, height }) => {
    if (![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > 1 || y + height > 1)
      throw new Error("Each motion_mask region must fit inside the image and have positive width and height.")
    return compact ? { x, y, w: width, h: height } : { x, y, width, height }
  })
  if (mask.feather === undefined) return { regions }
  if (typeof contract !== "string" || !/\bfeather["']?\s+(?:px|pixels)\b/i.test(contract)) return { regions, feather: mask.feather }
  const size = args.size ?? engine.presets?.[args.preset]?.size ?? engine.size?.default
  if (!/^\d+x\d+$/.test(size)) throw new Error("Give a video size to convert motion_mask feather to pixels.")
  return { regions, feather: Math.round(mask.feather * Math.min(...size.split("x").map(Number))) }
}

// The engine that made a take and why: how it was routed, whose engine order (the key's own, the
// operator's or the gateway's), the engine skipped because it was down and those passed over because
// the request did not fit them.
function renderedBy(job) {
  const resolved = job.resolved ?? {}
  const order = { user: "the user's engine order", operator: "the operator's engine order", default: "the gateway's engine order" }[resolved.role_source]
  const skipped = Array.isArray(resolved.fallback_skipped) ? resolved.fallback_skipped.filter((model) => typeof model === "string") : []
  const why = [typeof resolved.routed_by === "string" && `routed by ${resolved.routed_by}`, order, typeof resolved.fallback_from === "string" && `${resolved.fallback_from} was down, so it went to the next`,
    skipped.length && `passed over ${skipped.join(", ")}: the request did not fit ${skipped.length === 1 ? "it" : "them"}`].filter(Boolean)
  return `${job.model}${why.length ? ` (${why.join("; ")})` : ""}`
}

// Why a take with pinned frames or references cannot go to "@video": no engine in the key's order
// takes it. One outside the order that does can be named, or put in the order.
function outOfOrder(capabilities, outside, does) {
  if (!capabilities.order || !outside) return `Not asked: no engine behind @video ${does} now`
  return `Not asked: no engine in @video's order (${capabilities.order.join(" → ")}, ${{ user: "the user's", operator: "the operator's", default: "the gateway's" }[capabilities.order_source] ?? "the gateway's"}) ${does}; `
    + `${outside.model} does: name it as engine, or the user adds it with nurelcode connect roles set video ${[...capabilities.order, outside.model].join(",")}`
}

/**
 * The frames, motion and sound of a video for its review: with FFmpeg, a sheet of many time-stamped
 * frames for its motion and physics, a few full frames for detail, how motion carries across each of
 * joins (cuts into it or within it: ../ffmpeg/motion.js continuity) and its sound measured against
 * its picture; without, the frames Blender or the browser read. { frames, times, by, sheet?, cuts?,
 * sound? }, or { error } when nothing can read its frames.
 */
export async function readVideo({ workspace, file, count, joins = [], guide, context = {}, machine, deadline = Infinity, env = process.env, ffmpeg = findFFmpeg, find, browser = defaultBrowser, gateway }) {
  const own = await ffmpeg({ env }).catch(() => undefined)
  // Without FFmpeg, a video the gateway made is read from the gateway: its frames at evenly spaced
  // times, first and last included.
  if (!own && gateway) {
    const frames = await gatewayFrames({ ...gateway, count: Math.max(count, 7), env, signal: context.abort }).catch((error) => ({ error: error.message }))
    if (frames.frames) return frames
  }
  // A shot holds at most 8 pictures: with FFmpeg the sheet, the cuts and the sound's take three.
  const read = await blenderOrBrowser({ workspace, file, count: own ? Math.min(count, 4) : count, context, machine, deadline, env, ffmpeg, find, browser })
  if (!read?.frames) return read ?? { error: "neither FFmpeg, Blender nor a browser is there to read the video (nurelcode plugin add ffmpeg)" }
  if (!own) return read
  const { continuity, ffmpegSheet, motionTimeline } = await import("../ffmpeg/motion.js")
  context.metadata?.({ title: "Video: reading its motion" })
  const sheet = await ffmpegSheet({ file, count: guide?.times.length ?? (read.seconds > 12 ? 24 : 16), to: read.seconds, context, env, ffmpeg: async () => own })
  const cuts = joins.length ? await continuity({ joins, context, env, ffmpeg: async () => own }) : undefined
  const motion = await motionTimeline({ file, checkSlowZoom: Boolean(guide), context, env, ffmpeg: async () => own })
  context.metadata?.({ title: "Video: measuring its sound against its picture" })
  const sound = await soundReport({ file, context, env, ffmpeg: async () => own })
  return { ...read, ...(sheet?.picture ? { sheet, ...(guide ? { guide } : {}) } : {}), ...(cuts ? { cuts } : {}), ...(motion?.rows?.length ? { motion } : {}), ...(sound && !sound.error ? { sound } : sound?.error ? { soundError: sound.error } : {}) }
}

/**
 * A video's review recorded as a shot of kind video (recordMedia): its time-stamped sheet, its full
 * frames, the frames either side of its cuts and its sound picture (a spectrogram), described by the
 * vision model asked what it shows, whether its motion is physically right frame by frame, whether
 * motion carries across its cuts, and whether its sound matches its picture and the sound asked for;
 * checks are more questions for it. Resolves { frames: { shot, cite, description, … }, cuts?, sound_measured? }
 * for the tool's result, or { frames: "No frames: …" }.
 */
export async function recordVideo({ workspace, read, owner, context, deadline, agent, registry, native, clip, what, sound, shot, checks = [], fields, env = process.env, gateway }) {
  if (!read?.frames) return { frames: `No frames: ${read?.error ?? "nothing could read the video"}.` }
  const pictures = [...(read.sheet ? [read.sheet.picture] : []), ...read.frames, ...(read.cuts?.picture ? [read.cuts.picture] : []), ...(read.sound?.picture ? [read.sound.picture] : []), ...(read.guide ? [read.guide.picture] : [])]
  const previs = read.guide && { ...(read.guide.preview ? { preview: read.guide.preview } : {}), from: read.guide.from, seconds: read.guide.seconds, outputSeconds: read.sheet.seconds, picture: pictures.length }
  const order = { frames: read.sheet ? 1 : 0 }
  const said = [
    read.sheet ? `Picture 1 is a sheet of ${read.sheet.times.length} frames of ${what}, in reading order (left to right, top to bottom), each stamped with its time in seconds.` : "",
    read.frames.length > 1 ? `${read.sheet ? `Pictures ${order.frames + 1}-${order.frames + read.frames.length} are full frames of it` : `The first ${read.frames.length} pictures are frames of ${what}`}, taken at ${read.times.join(", ")} s.`
      : `${read.sheet ? `Picture ${order.frames + 1}` : "The first picture"} is a sheet of ${read.times.length} frames of ${read.sheet ? "it" : what}, in reading order, taken at ${read.times.join(", ")} s.`,
    read.cuts?.picture ? `Picture ${order.frames + read.frames.length + 1} has a row per cut: the three frames before it and the three after, each labelled.` : "",
    read.sound?.picture ? `Picture ${pictures.length - (previs ? 1 : 0)} is a spectrogram of its sound (time across, pitch up, brightness for loudness).` : "",
    previs ? `Picture ${previs.picture} is the rough motion guide. Compare its cells with picture 1 at matching fractions of the shot. Check positions, pauses and camera movement. Allow changes in appearance. Guide duration ${previs.seconds.toFixed(3)} s, output ${previs.outputSeconds.toFixed(3)} s.` : "",
  ].filter(Boolean).join(" ")
  const physics = read.sheet ? " Then judge its motion and physics over time, on the sheet: sudden jumps in position, size or speed; things that change shape, number or identity (a biplane that becomes a monoplane); a camera that moves differently from what was asked or reverses; things that fall up or float. Name the times where something is wrong, and say plainly when nothing is." : ""
  // Which way a thing moves is measured; which way it faces is the vision model's to read, one frame
  // at a time, which it does far better than following motion across frames.
  const travel = read.motion ? ` How the picture moves, as NurelCode measured it (approximate: "something" is what moves against the background, often the subject, and when it fills the picture its motion can read as the camera's):\n${read.motion.text}\n`
    + "For every stretch where something moves, find that thing on the sheet at those times and say which way it faces (where a vehicle's nose, a person's or animal's head points). Report mismatches with the requested motion and their times. Account for camera movement, deliberate reversing, strafing and turns. If direction is unclear, say so. Moving away from the camera shows as shrinking (the camera seeming to pull back), towards it as growing." : ""
  const cutsSaid = read.cuts ? ` Motion across its cuts, as NurelCode measured it (approximate: a large moving subject can read as camera motion): ${read.cuts.joins.map((join) => join.line).join("; ")}. Judge on the cut frames whether motion, direction and speed carry across each cut, or whether it jolts.` : ""
  const heard = read.sound?.sound
    ? ` ${read.sound.table}\nThe sound asked for: ${sound ? `"${sound.slice(0, 1000)}"` : "nothing was described, so the model chose its own"}. `
      + "Judge the sound against the picture, stretch by stretch: is something heard that fits each thing seen moving or working (a running engine as a steady deep or tonal sound while a propeller turns; footsteps while someone walks)? Is anything silent that should sound, or is there sound with nothing on screen to make it (music, voices or effects nobody asked for)? Does it match the sound asked for? Say plainly when it does not."
    : read.sound ? " The video has no sound track: say so if what is seen should make sound." : read.soundError ? ` Its sound could not be measured (${read.soundError}).` : ""
  // The shot it was planned as: its camera is checked against the measured motion, its end against its last frames.
  const planned = shot ? ` It was planned as ${shot.plan ? `shot ${shot.number ?? "?"} of "${shot.plan}"` : "a shot"}: the camera ${shot.camera.trim().toLowerCase() === "static" ? "stays still (a locked tripod shot)" : `does one thing: ${shot.camera}`}${shot.ends_on ? `, and it ends on: ${shot.ends_on}` : ""}. Say whether the camera did exactly that${read.motion ? " (compare with the measured motion)" : ""}, and whether its last frames show that end.` : ""
  const question = `${said} Describe what the video shows and how it changes over time: subject, motion, camera, style, colors and any text. Say where it does not match what was asked or looks broken (distorted or melting shapes, flicker, garbled text, frozen frames).${planned}${physics}${travel}${cutsSaid}${heard}${checks.length ? ` ${checks.join(" ")}` : ""}`
  const recorded = await recordMedia({ workspace, frames: pictures, kind: "video", owner, context, deadline, agent, registry, native, unseen: UNSEEN, clip, question,
    fields: { ...fields, ...(previs ? { previs } : {}), times: read.times, framesBy: read.by, ...(read.sheet ? { sheetTimes: read.sheet.times } : {}), ...(read.cuts?.picture ? { joinPicture: order.frames + read.frames.length + 1 } : {}), ...(read.cuts ? { cuts: read.cuts.joins.map((join) => join.line) } : {}), ...(read.motion ? { motionTable: read.motion.text } : {}),
      ...(read.sound?.sound ? { soundTable: read.sound.table, loudness: read.sound.loudness } : read.sound ? { soundTable: read.sound.table } : {}) } })
  const continuity = await superviseInBackground({ workspace, registry, env, id: recorded.shot, session: context.sessionID, plan: fields.plan?.plan, gateway })
  return { frames: recorded, ...(previs ? { previs } : {}), ...(continuity ? { continuity } : {}), ...(read.motion ? { motion: read.motion.text } : {}), ...(read.cuts ? { cuts: read.cuts.joins.map((join) => join.line) } : {}), ...(read.sound ? { sound_measured: read.sound.table } : {}) }
}

/**
 * Frames of a video the gateway made, read from the gateway (GET /v1/videos/{id}/content?variant=frame,
 * as PNG), count of them evenly spaced from its first frame to its last: { frames, times, by }.
 */
export async function gatewayFrames({ provider, id, count, seconds, env = process.env, transport = fetch, signal }) {
  const { request } = await import("../../endpoints.js")
  const ask = (at) => request(provider, `videos/${encodeURIComponent(id)}/content?variant=frame&at=${at}&format=png`, undefined, env, 60000, transport, "video", signal)
    .then((response) => response.arrayBuffer()).then((bytes) => Buffer.from(bytes))
  const length = Number(seconds) || undefined
  // Without the length known, the first and last frames bound it, and the rest are fractions between.
  const times = Array.from({ length: count }, (_, index) => index === 0 ? "first" : index === count - 1 ? "last" : length ? String(Math.round(index / (count - 1) * length * 100) / 100) : undefined)
  const frames = []
  for (const at of times.filter(Boolean)) frames.push(await ask(at))
  if (frames.some((frame) => frame.subarray(1, 4).toString() !== "PNG")) throw new Error("the gateway did not answer with PNG frames")
  const shown = times.filter(Boolean).map((at) => at === "first" ? 0 : at === "last" ? length ?? "end" : Number(at))
  return { frames, times: shown, by: "the gateway" }
}

// The last frame of a video in directory, as continue_from takes it: an image the next take starts
// from, kept in .nurel/artifacts. { bytes, type, relative } as readImage gives an image.
async function lastFrame({ directory, file, stem, context, env, ffmpeg }) {
  const root = await realpath(directory)
  const found = await realpath(path.resolve(root, file)).catch(() => { throw new Error(`There is no video ${file} in ${root}`) })
  if (!found.startsWith(`${root}${path.sep}`)) throw new Error(`The video ${file} is outside the project (${root})`)
  const read = await ffmpegFrames({ file: found, last: true, context, env, ffmpeg })
  if (!read) throw new Error("continue_from needs NurelCode's FFmpeg to take the last frame, and it is not set up here (nurelcode plugin add ffmpeg); give that frame as input_reference instead")
  if (read.error) throw new Error(`Could not take the last frame of ${file}: ${read.error}`)
  const saved = await resultPath(directory, undefined, { extensions: [".png"], name: `${stem}.start.png` })
  await writeFile(saved.file, read.frames[0])
  return readImage(directory, saved.relative)
}

// What the gateway made of what was asked (its job's resolved size, seconds, preset and seed), and a
// note when that is not what was asked: the gateway changes a length or size its model cannot make
// to the nearest it can.
export function resolvedVideo(job, args) {
  const resolved = job?.resolved && typeof job.resolved === "object" ? job.resolved : {}
  const fields = Object.fromEntries([["seconds", resolved.seconds ?? args.seconds], ["size", resolved.size ?? args.size], ["preset", resolved.preset ?? args.preset],
    ["seed", resolved.seed ?? args.seed], ["fps", resolved.fps]].filter(([, value]) => value !== undefined))
  const changed = [args.seconds !== undefined && Number.isFinite(Number(resolved.seconds)) && Math.abs(Number(resolved.seconds) - args.seconds) > 0.05 && `${resolved.seconds} s (asked ${args.seconds} s)`,
    args.size !== undefined && typeof resolved.size === "string" && resolved.size !== args.size && `${resolved.size} (asked ${args.size})`].filter(Boolean)
  return { fields, ...(changed.length ? { note: `The model made it ${changed.join(" at ")}, the nearest it can.` } : {}) }
}

/** What a video at output is for the gallery: "test" for a trial file (test-*.mp4), else undefined. */
export function purposeOf(output) {
  return typeof output === "string" && /^test[-_.]/i.test(path.basename(output)) ? "test" : undefined
}

// Starts the continuity check of a recorded take (src/continuity.js) and says what the agent gets:
// a note when it is done, and the findings still open from the plan's earlier takes.
async function superviseInBackground({ workspace, registry, env, id, session, plan, gateway }) {
  const { readBible, superviseTake } = await import("../../continuity.js")
  const shot = await readShot(workspace, id)
  if (!shot) return undefined
  const { continuitySupervisor, visionReader } = await import("../../app-shot.js")
  const reader = registry ? await visionReader({ registry, workspace, env }).catch(() => undefined) : undefined
  const supervisor = reader ? await continuitySupervisor({ registry, workspace, env }).catch(() => undefined) : undefined
  // The supervisor's questions are about moments of the take: their frames, cut from its clip into the
  // project, where what reads images may open them, and removed once the check ends.
  const written = []
  const frames = async (times) => {
    const { findFFmpeg } = await import("../ffmpeg/install.js")
    const { ffmpeg: run } = await import("../ffmpeg/run.js")
    const found = await findFFmpeg({ env })
    if (!found || !shot.clip) return []
    const folder = path.join(workspace, ".nurel", "continuity", "frames")
    await import("node:fs/promises").then((fs) => fs.mkdir(folder, { recursive: true }))
    return Promise.all(times.map(async (time) => {
      const name = `${shot.id}-${Math.round(time * 100)}.png`
      written.push(path.join(folder, name))
      await run(found, ["-ss", String(time), "-i", path.join(workspace, ".nurel", "screenshots", shot.clip), "-frames:v", "1", "-vf", "scale=960:-2", "-update", "1", "-y", path.join(folder, name)], { cwd: folder, timeoutMs: 60000 })
      return path.join(".nurel", "continuity", "frames", name)
    }))
  }
  // The gateway's clip analysis of its own job: facts measured in seconds, before any model looks.
  const analyze = gateway ? async (query) => (await import("../../clip-analysis.js")).analyseJob({ provider: gateway.provider, id: gateway.job, query, env, transport: gateway.transport, agent: gateway.agent }) : undefined
  void superviseTake({ workspace, shot, session, reader, supervisor, frames, analyze })
    .then(() => import("node:fs/promises")).then((fs) => Promise.all(written.map((file) => fs.rm(file, { force: true })))).catch(() => {})
  const open = (await readBible(workspace, plan)).findings.filter((finding) => finding.status === "open" && finding.shot !== id)
  return { analysis: gateway ? "requested" : "local", check: reader ? `The continuity supervisor (${reader.model} looks${supervisor ? `, ${supervisor.model} judges` : ""}) checks this take against the plan's bible in the background; its findings reach you as a note on your next message.`
    : "Nothing that reads images is set up or loaded, so this take's continuity and physics stay unchecked: say so, and do not call the film done on it.",
    ...(open.length ? { open_findings: open.slice(0, 12).map((finding) => `${finding.id} (${finding.kind}, ${finding.severity}${finding.number ? `, shot ${finding.number}` : ""}${finding.at !== null && finding.at !== undefined ? ` at ${finding.at} s` : ""}): ${finding.what}`) } : {}) }
}

// The gateway's warnings on a job ({ code, message } or text, from its answer to the POST and its
// status), each once, as lines for the agent.
export function gatewayWarnings(lists) {
  const lines = lists.flatMap((list) => Array.isArray(list) ? list : []).map((item) => typeof item === "string" ? item : typeof item?.message === "string" ? `${item.message}${typeof item.code === "string" ? ` (${item.code})` : ""}` : undefined)
    .filter((item) => typeof item === "string" && item.trim()).map((item) => item.slice(0, 500))
  return [...new Set(lines)]
}

/**
 * The gateway job that made a video in directory (a take workflow_video recorded: by its content, else
 * its path), while the gateway still keeps it (a day, less an hour's margin): { id }, else undefined.
 */
export async function gatewayTake(workspace, directory, file) {
  const root = await realpath(directory)
  const found = await realpath(path.resolve(root, file)).catch(() => { throw new Error(`There is no video ${file} in ${root}`) })
  if (!found.startsWith(`${root}${path.sep}`)) throw new Error(`The video ${file} is outside the project (${root})`)
  const hash = await fileHash(found).catch(() => undefined)
  const { listShots } = await import("../../screenshots.js")
  const takes = (await listShots(workspace)).filter((shot) => shot.kind === "video" && typeof shot.job === "string" && /^[\w.-]{1,128}$/.test(shot.job) && Number(shot.at) > Date.now() - 23 * 3600000)
  // By content; of takes with the same content (one copied over another), the one written at that path.
  const same = takes.filter((shot) => hash && shot.sha256 === hash)
  const take = same.find((shot) => shot.file === path.relative(root, found)) ?? same[0] ?? takes.find((shot) => shot.file === path.relative(root, found) && !shot.sha256)
  return take ? { id: take.job } : undefined
}

function byteSize(bytes) {
  return bytes >= 1024 * 1024 ? `${Math.round(bytes / 1024 / 1024 * 10) / 10} MB` : bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} bytes`
}

// What a placed video tells beside its file (placeVideo): where it plays, its poster, where the model's
// MP4 stays, its codec and whether NurelCode converted it.
export function placement(placed, target) {
  return { ...(target ? { target } : {}), ...(placed.poster ? { poster: placed.poster } : {}), ...(placed.mp4 ? { mp4: placed.mp4 } : {}),
    ...(placed.codec ? { codec: placed.codec } : {}), ...(placed.converted ? { converted: true } : {}) }
}

// Frames by NurelCode's FFmpeg when it is set up, else by Blender, else by the browser, else undefined.
export async function blenderOrBrowser({ workspace, file, count, context, machine, deadline, env, ffmpeg = findFFmpeg, find, browser = defaultBrowser }) {
  const running = () => {
    context.abort?.throwIfAborted()
    if (deadline <= Date.now()) throw new DOMException("The operation was aborted due to timeout", "TimeoutError")
  }
  running()
  const own = await ffmpegFrames({ file, count, context, env, ffmpeg })
  running()
  if (own?.frames) return own
  const blender = await videoFrames({ workspace, file, count, context, machine, deadline, env, ...(find ? { find } : {}) })
  running()
  if (blender?.frames) return blender
  const chosen = await browser(env)
  running()
  if (!chosen) return blender ?? own
  const sheet = await browserFrames({ file, count, browser: chosen, signal: context.abort, deadline }).catch((error) => {
    context.abort?.throwIfAborted()
    if (error?.name === "TimeoutError") throw error
    return { error: `The browser could not read it: ${error.message}` }
  })
  return sheet.frames ? sheet : blender ?? own ?? sheet
}

// The browser workflow_app_view would use, without ever asking to install one: NURELCODE_BROWSER,
// NurelCode's own, then one found on this machine.
export async function defaultBrowser(env) {
  const { findBrowser } = await import("../../app-view.js")
  if (env.NURELCODE_BROWSER) return findBrowser(env)
  const { managedBrowser } = await import("../browser/install.js")
  return await managedBrowser({ env }).catch(() => undefined) ?? await findBrowser(env)
}

/**
 * A sheet of count frames, evenly spaced, drawn by a headless browser from the video served on this
 * machine's loopback for the moment: { frames: [the sheet as PNG], times, by }, or { error } when the
 * browser cannot decode it.
 */
export async function browserFrames({ file, count, browser, signal, deadline = Infinity }) {
  signal?.throwIfAborted()
  if (deadline <= Date.now()) throw new DOMException("The operation was aborted due to timeout", "TimeoutError")
  const take = (signal) => readBrowserFrames({ file, count, browser, signal })
    .catch((error) => { signal?.throwIfAborted(); throw error })
  return Number.isFinite(deadline) ? withTimeout(deadline - Date.now(), take, signal) : take(signal)
}

async function readBrowserFrames({ file, count, browser, signal }) {
  signal?.throwIfAborted()
  const { viewApp } = await import("../../app-view.js")
  const size = (await stat(file)).size
  const server = http.createServer((request, response) => {
    if (request.url === "/") return response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(sheetPage(count))
    if (request.url !== "/video.mp4") return response.writeHead(404).end()
    // The browser seeks with byte ranges.
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? "")
    const start = range?.[1] ? Number(range[1]) : range?.[2] ? Math.max(0, size - Number(range[2])) : 0
    const end = range?.[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1
    // createReadStream throws on such a range, in this handler, where nothing would catch it.
    if (start > end || start >= size) return response.writeHead(416, { "content-range": `bytes */${size}` }).end()
    response.writeHead(range ? 206 : 200, { "content-type": "video/mp4", "accept-ranges": "bytes", "content-length": end - start + 1,
      ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}) })
    createReadStream(file, { start, end }).on("error", () => response.destroy()).pipe(response)
  })
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve))
  try {
    signal?.throwIfAborted()
    const view = await viewApp(`http://127.0.0.1:${server.address().port}/`, { browser, waitMs: 8000, width: 1280, height: 720, signal })
    if (!view.title.startsWith("frames ready ")) return { error: view.title.startsWith("frames failed: ") ? view.title.slice(15) : "it did not finish reading the video in time" }
    return { frames: [view.png], times: view.title.slice(13).split(",").map(Number), by: `the browser (${typeof browser === "string" ? path.basename(browser) : browser.label})` }
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

// The page that draws the frames: seeking the video to each moment in turn and drawing it into its
// cell; its title says when it is done, or why it failed.
function sheetPage(count) {
  return `<!doctype html><meta charset="utf-8"><title>reading</title><body style="margin:0;background:#000"><canvas id="sheet" width="1280" height="720"></canvas><script>
const count = ${count}
const video = document.createElement("video")
video.muted = true
video.preload = "auto"
video.onerror = () => { document.title = "frames failed: the browser cannot decode it (" + (video.error && (video.error.message || "code " + video.error.code)) + ")" }
video.onloadeddata = async () => {
  const sheet = document.getElementById("sheet").getContext("2d")
  const columns = Math.ceil(Math.sqrt(count)), rows = Math.ceil(count / columns)
  const cell = { width: 1280 / columns, height: 720 / rows }
  const scale = Math.min(cell.width / video.videoWidth, cell.height / video.videoHeight)
  const times = []
  for (let index = 0; index < count; index++) {
    const time = (index + 0.5) * video.duration / count
    await new Promise((resolve) => { video.onseeked = resolve; video.currentTime = time })
    const width = video.videoWidth * scale, height = video.videoHeight * scale
    sheet.drawImage(video, (index % columns) * cell.width + (cell.width - width) / 2, Math.floor(index / columns) * cell.height + (cell.height - height) / 2, width, height)
    times.push(time.toFixed(2))
  }
  document.title = "frames ready " + times.join(",")
}
video.src = "/video.mp4"
</script>`
}

// An MP4 (or QuickTime) file names its brand in a box of type ftyp at its start.
export async function isMP4(file) {
  const handle = await open(file)
  const head = Buffer.alloc(12)
  await handle.read(head, 0, 12, 0).finally(() => handle.close())
  return head.toString("latin1", 4, 8) === "ftyp"
}
