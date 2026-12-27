import { acceptsShot, adapterPlan, supportsAdapters, usesAdapterCatalog } from "./adapters.js"
import { direction } from "./direction.js"
import { createHash, randomUUID } from "node:crypto"
import { copyFile, lstat, readFile, realpath, writeFile } from "node:fs/promises"
import path from "node:path"
import { continuityByShot, settled } from "../../continuity.js"
import { withLock } from "../../lock.js"
import { loadRegistry } from "../../registry.js"
import { fileHash } from "../../video-use.js"
import { connectRole } from "../connect.js"
import { COMPOSE_CLIPS, runCompose, runVideoCheck } from "../ffmpeg/compose.js"
import { findFFmpeg } from "../ffmpeg/install.js"
import { ffmpegFrames, probe } from "../ffmpeg/run.js"
import { checkTarget, placeVideo, targetExtensions } from "./place.js"
import { resultPath, writeResult } from "../media.js"

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const projectName = /^[a-zA-Z0-9_-]{1,64}$/

// Stay inside both the duration limit and the smaller frame budget at full
// resolution. Balance a short tail rather than asking for a sub-minimum take.
export function timeline(seconds, offer, high) {
  const limits = offer.seconds
  const fps = limits?.fps
  const frames = Math.min(limits?.max_frames ?? Infinity, limits?.max_frames_at_max_area ?? Infinity)
  const maximum = Math.min(limits?.max, fps > 0 ? frames / fps : Infinity)
  const minimum = Math.max(0.5, limits?.min ?? 0.5)
  if (!(maximum >= minimum && seconds >= minimum)) throw new Error("Connect must advertise a usable video duration range")
  const preferred = high && minimum <= 5 && seconds > maximum ? Math.min(maximum, 5) : maximum
  const count = Math.ceil(seconds / preferred) * minimum <= seconds ? Math.ceil(seconds / preferred) : Math.ceil(seconds / maximum)
  if (count > COMPOSE_CLIPS || count * minimum > seconds) throw new Error("This duration cannot be covered with the available take lengths")
  const boundary = (index) => Math.round(index * seconds / count * 1000) / 1000
  return Array.from({ length: count }, (_, index) => ({ start: boundary(index), end: boundary(index + 1) }))
}

// Restore only generation settings. File paths, output and task identity must still
// pass through the ordinary caller and task admission checks. produce rehashes
// every input and checks the key again under the project lock.
const revisionFields = ["project", "output", "target", "task_id", "input_reference", "last_frame", "continue_from", "references", "frames", "timeout_seconds"]
const generationFields = ["prompt", "intent", "seconds", "continuity", "preset", "beats", "controls", "audio", "sound", "size", "engine", "seed", "shot", "loras", "lora_intent", "first_frame_mode"]

// The coordinator sometimes sends just the retry key and replacement range.
// Only reuse paths previously supplied by that coordinator in the same session.
// Coders always resubmit paths through task admission, including after restart.
const pendingTemplates = new Map()
function templateScope(options, key) {
  if (options.requester !== "main" || !options.context?.sessionID) return
  return digest([options.directory, options.context.sessionID, options.context.agent, options.args.task_id, key])
}

export async function restoreRevision(options) {
  const { directory } = options
  const scope = templateScope(options, options.args.retry_key)
  const args = { ...pendingTemplates.get(scope), ...options.args }
  if (!projectName.test(args.project ?? "") || !args.redo || Object.keys(args).some((name) =>
    !revisionFields.includes(name) && !["redo", "retry_key"].includes(name) && args[name] !== undefined))
    throw new Error("Copy the held retry template and change only redo.prompt")
  const root = await realpath(directory)
  const projectFolder = path.join(root, "video-projects", args.project)
  const file = path.join(projectFolder, "project.json")
  if (await realpath(file) !== file || !(await lstat(file)).isFile()) throw new Error("Expected a regular video manifest")
  const state = JSON.parse(await readFile(file, "utf8"))
  if (state.version !== 1 || state.key !== args.retry_key || state.settings?.motion || digest([state.settings, state.hashes]) !== state.key)
    throw new Error("Cannot restore this revision. Use the original request with redo.")
  const { retry_key, ...request } = args
  return { ...Object.fromEntries(generationFields.map((key) => [key, state.settings[key]])), ...request }
}

export async function produce(options, runTake) {
  const { args, motion, workspace, directory, context = {}, env = process.env, ffmpeg = findFFmpeg } = options
  if (!Number.isFinite(args.seconds) || args.seconds < 0.5 || args.seconds > 60) throw new Error("A video project needs seconds from 0.5 to 60")
  if (args.project !== undefined && (typeof args.project !== "string" || !projectName.test(args.project))) throw new Error("Use a short project name with letters, numbers, _ or -")
  if (args.quality && args.preset && args.quality !== args.preset) throw new Error("Choose one quality or matching preset")
  if (args.takes > 1 || args.variation_of || args.motion_mask) throw new Error("Use one take per continuous project and apply masks after composition.")
  if (args.references && (args.input_reference || args.continue_from || args.last_frame) || args.input_reference && args.continue_from)
    throw new Error("Choose one initial reference method for the project")
  if (!args.prompt?.trim() || args.prompt.length > 32000 || args.redo?.prompt?.length > 32000) throw new Error("Describe the shot in at most 32000 characters")
  await checkTarget(args.target, { env, ffmpeg })
  if (args.audio === false && args.sound) throw new Error("Remove sound instructions for a muted video")
  if (args.redo && !args.redo.prompt?.trim()) throw new Error("Describe the revision in redo.prompt")
  const found = await ffmpeg({ env })
  if (!found) throw new Error("Install the FFmpeg plugin to assemble and verify a video project")
  const root = await realpath(directory)
  const beats = motion?.beats ?? args.beats
  if (motion && args.beats) throw new Error("Use the approved storyboard beats for guided shots")
  if (beats && (!Array.isArray(beats) || !beats.length || beats.length > 12 || beats[0]?.at !== 0 && !motion ||
    beats.some((beat, index) => !Number.isFinite(beat?.at) || beat.at < 0 || beat.at > args.seconds || index && beat.at <= beats[index - 1].at ||
      typeof beat.action !== "string" || !beat.action.trim() || beat.action.length > 200)))
    throw new Error("Give 1–12 increasing timed beats beginning at 0 within the shot, each with an action up to 200 characters")
  const settings = { motion, scene: options.scene, intent: args.intent, beats: args.beats, controls: args.controls, prompt: args.prompt, seconds: args.seconds, continuity: args.continuity ?? "high", preset: args.quality ?? args.preset,
    audio: args.audio, sound: args.sound, size: args.size, engine: args.engine, seed: args.seed, shot: args.shot, loras: args.loras, lora_intent: args.lora_intent,
    input_reference: args.input_reference, references: args.references, last_frame: args.last_frame, continue_from: args.continue_from, first_frame_mode: args.first_frame_mode }
  const assets = [motion?.file, args.input_reference, args.last_frame, args.continue_from, ...args.references ?? []].filter(Boolean)
  const images = { frame: 0, reference: 0 }
  const hashes = await Promise.all(assets.map(async (file) => {
    const source = await realpath(path.resolve(root, file))
    if (!source.startsWith(root + path.sep)) throw new Error("Video inputs must be in the project")
    if (!motion && file !== args.continue_from) {
      const bytes = (await lstat(source)).size
      const kind = args.references ? "reference" : "frame"
      images[kind] = Math.max(images[kind], bytes)
    }
    return fileHash(source)
  }))
  const key = digest([settings, hashes])
  const project = args.project ?? key.slice(0, 16)
  const folder = `video-projects/${project}`
  const manifest = await resultPath(root, folder + "/project.json", { extensions: [".json"] })
  if (await realpath(path.dirname(manifest.file)) !== path.dirname(manifest.file)) throw new Error("A video project cannot be a symlink")
  const extensions = targetExtensions(args.target)
  const output = (args.output || args.target) && await resultPath(root, args.output, { extensions, name: `${project}-${randomUUID()}${extensions[0]}` })
  if (output && (output.relative.toLowerCase().startsWith("video-projects/") || assets.some((file) => path.resolve(root, file) === output.file)))
    throw new Error("Choose an output outside the project cache and distinct from its sources")
  const check = async () => {
    context.abort?.throwIfAborted()
    if (Date.now() >= options.deadline) throw new Error("Video project deadline reached")
    await options.ready?.()
  }
  await check()
  return withLock(manifest.file, async () => {
    await check()
    const existing = await lstat(manifest.file).catch((error) => { if (error.code !== "ENOENT") throw error })
    if (existing && !existing.isFile()) throw new Error("Expected a regular video manifest")
    const state = existing ? JSON.parse(await readFile(manifest.file, "utf8")) : { version: 1, key, settings, hashes, segments: [], revisions: [] }
    if (state.version !== 1 || state.key !== key) throw new Error("The original settings or sources changed. Use the original brief with redo or choose another project.")
    const save = async () => {
      await check()
      await writeResult(manifest.file, (file) => writeFile(file, JSON.stringify(state, null, 2) + "\n"))
    }
    const redo = args.redo
    const revision = digest(redo ?? null)
    const complete = state.timeline && state.segments.length === state.timeline.length && !state.pending && (!redo || state.revisions.at(-1)?.id === revision)
    const role = complete ? undefined : await connectRole(await loadRegistry(options.registry, workspace), motion ? "video-edit" : "video", { env, transport: options.transport, requireFresh: true, signal: context.abort })
    const caps = role?.capabilities
    if (!complete && !caps) throw new Error("Cannot confirm the current Connect video limits. Retry this project when the gateway is available.")
    const offer = complete ? { model: state.engine } : motion ? await guidedOffer(caps, motion, args, root, found, context) : (caps.engines ?? [caps]).find((item) => {
      if (!args.engine && caps.order && !caps.order.includes(item.model)) return false
      if ((state.engine ?? args.engine) && item.model !== (state.engine ?? args.engine)) return false
      if (args.audio && !(item.audio === true || /^generated/i.test(item.audio))) return false
      const fromImage = Boolean(args.input_reference || args.continue_from)
      if (!acceptsShot(args, item, fromImage, true, { ...images, limit: caps.limits?.image_max_bytes }) || !supportsAdapters(args, item, fromImage)) return false
      if (!item.seconds?.max) return false
      const needsFrame = args.input_reference || args.continue_from || args.seconds > item.seconds.max || args.seconds * item.seconds.fps > item.seconds.max_frames_at_max_area
      return !needsFrame || item.inputs?.first_frame !== false && (item.inputs?.first_frame || item.tasks?.includes("i2v"))
    })
    if (!offer && Object.keys(args.controls ?? {}).length) throw new Error("Unsupported video control or incompatible shot settings. Choose controls advertised for this engine.")
    if (!offer) throw new Error("No enabled Connect video engine confirms the requested duration, references, audio, adapters and continuation capabilities")
    if (state.provider && role && state.provider !== role.providerID) throw new Error("Resume this project with its original Connect provider")
    state.provider ??= role?.providerID
    if (state.engine && state.engine !== offer.model) throw new Error("The project editor has changed. Restore it before continuing.")
    const projectAdapters = !complete && !motion && usesAdapterCatalog(args)
      ? adapterPlan(args, offer, Boolean(args.input_reference || args.continue_from)) : undefined
    if (projectAdapters) {
      if (state.adapterPlan && digest(state.adapterPlan) !== digest(projectAdapters))
        throw new Error("The video adapter changed. Restore its original revision and settings or start a new project.")
      state.adapterPlan = projectAdapters
    }
    state.engine = offer.model
    const spans = state.timeline ??= timeline(args.seconds, offer, settings.continuity === "high").map((span) =>
      motion ? { start: Math.round(span.start), end: Math.round(span.end) } : span)
    if (motion && !Number.isInteger(args.seconds)) throw new Error("The guided editor needs whole-second segments")
    if (!complete && !motion && spans.length > 1 && (offer.inputs?.first_frame === false || !offer.inputs?.first_frame && !offer.tasks?.includes("i2v")))
      throw new Error("Connect does not confirm image continuation")
    if (!Array.isArray(spans) || !spans.length || spans.length > COMPOSE_CLIPS || spans.at(-1).end !== args.seconds ||
      spans.some((span, index) => span.start !== (spans[index - 1]?.end ?? 0) || !(span.end > span.start)))
      throw new Error("Invalid project timeline")
    if (!complete && spans.some((span) => span.end - span.start > offer.seconds.max + 0.001 || span.end - span.start < offer.seconds.min - 0.001))
      throw new Error("The editor no longer supports this project's segment lengths")
    if (redo && (!spans.some((span) => span.start === redo.start) || !spans.some((span) => span.end === redo.end) || !(redo.end > redo.start) || redo.end > (state.segments.at(-1)?.end ?? 0)))
      throw new Error(`Redo must cover complete existing segments. Boundaries in seconds: 0, ${spans.map((span) => span.end).join(", ")}`)
    if (options.compactRetry && redo && state.revisions.some((entry) =>
      entry.id !== revision && entry.redo.start < redo.end && entry.redo.end > redo.start))
      throw new Error("Already attempted a repair for this interval. Report the remaining hold or use the full request for a deliberate revision.")
    if (state.pending && state.pending !== revision) throw new Error("Resume the interrupted revision with its original redo request first")
    if (!existing) await save()
    const valid = async (entry) => {
      if (!entry || !entry.file?.startsWith(folder + "/")) return false
      const file = path.join(root, entry.file)
      if (path.dirname(file) !== path.dirname(manifest.file) || await realpath(file).catch(() => null) !== file) return false
      return await fileHash(file) === entry.sha256
    }
    const generated = []
    const summary = () => ({ project, manifest: manifest.relative, generated, segments: state.segments.map(({ start, end, file, execution }) => ({ start, end, file, ...execution })) })
    const openMajor = (finding) => finding.status === "open" && finding.severity === "major"
    const inspect = async (item, cached) => {
      await check()
      if (item.execution?.adapter_mismatch) {
        if (state.pending) {
          delete state.pending
          await save()
        }
        return { ...summary(), status: "held", published: false,
          holds: [{ file: item.file, start: item.start, end: item.end, warnings: item.warnings }],
          next: "The engine or adapter report conflicts with this shot. Check the gateway and redo this range before continuing." }
      }
      await settled([item.shot], Math.max(0, Math.min(180000, (options.deadline ?? Infinity) - Date.now())), context.abort)
      await check()
      const lookup = async () => {
        const report = (await continuityByShot(workspace, { hashes: true })).get(item.shot)
        return report?.hashes?.includes(item.sha256) ? report : undefined
      }
      item.review = await lookup()
      // Retry the evidence on resume. Never spend another generation on a lost review.
      if (cached && (!item.review || item.review.checked === "unreviewed") && !item.review?.findings.some(openMajor)) {
        const retry = await runVideoCheck({ ...options, boundaries: item === state.cut ? spans.slice(1).map((span) => span.start) : [], args: { file: item.file, task_id: args.task_id,
          intent: (args.intent ?? item.prompt ?? continuous()).slice(0, 2000),
          shot: { plan: args.shot?.plan ?? project, camera: args.shot?.camera ?? "continuous framing" } } })
        if (retry.frames?.shot && retry.sha256 === item.sha256) {
          item.originalShot ??= item.shot
          item.shot = retry.frames.shot
          item.review = await lookup()
        }
      }
      if (item.review?.checked === "checked" && !item.review.findings.some(openMajor)) return
      if (state.pending && item.review?.findings.some(openMajor)) delete state.pending
      await save()
      const repair = item.review?.findings.some(openMajor)
      const alreadyRetried = state.revisions.some(({ redo }) => item === state.cut || redo.start < item.end && redo.end > item.start)
      const retry = repair && !motion && !alreadyRetried ? {
        ...Object.fromEntries(revisionFields.filter((name) => args[name] !== undefined).map((name) => [name, args[name]])),
        project, retry_key: key, redo: { start: item.start ?? 0, end: item.end ?? args.seconds, prompt: "" },
      } : undefined
      const scope = templateScope(options, key)
      if (scope && retry) {
        if (pendingTemplates.size >= 64) pendingTemplates.delete(pendingTemplates.keys().next().value)
        pendingTemplates.set(scope, structuredClone(retry))
      }
      return { ...summary(), status: "held", published: false, retry, holds: [{ file: item.file, start: item.start, end: item.end, review: item.review ?? "missing" }],
        next: retry ? "Output withheld. Use holds[0].file for inspection. Send retry as workflow_video arguments with only redo.prompt filled in. After one failed repair report the remaining hold."
          : repair && alreadyRetried ? "The revised take is still held. Report the remaining findings before trying another approach."
          : repair ? "Repair the flagged range with redo. Keep the original project settings." : "Resume the same request when visual review is available." }
    }
    const continuous = () => args.intent ?? args.prompt.slice(0, 1000) + "\n" + state.segments.map((item) => `${item.start}-${item.end}s ${item.prompt.slice(0, 600)}`).join("\n")
    for (const [index, span] of spans.entries()) {
      await check()
      const old = state.segments[index]
      const replace = !complete && redo && span.start >= redo.start && span.end <= redo.end && old?.revision !== revision
      if (old && (old.start !== span.start || old.end !== span.end || Math.abs(old.seconds - (span.end - span.start)) > 0.001))
        throw new Error("The saved segment does not match the timeline")
      if (!replace && await valid(old)) {
        const held = await inspect(old, true)
        if (held) return held
        continue
      }
      if (old && !replace) throw new Error(`Segment ${index + 1} changed or is missing. Restore it or request redo for that range.`)
      if (replace && state.revisions.at(-1)?.id !== revision && !state.pending) {
        state.revisions.push({ id: revision, redo, previous: state.segments.slice(), cut: state.cut })
        state.pending = revision
        delete state.cut
        await save()
      }
      context.metadata?.({ title: `Video project ${project} · segment ${index + 1}/${spans.length} · ${span.start}–${span.end} s` })
      const previous = state.segments[index - 1]
      const seconds = Number((span.end - span.start).toFixed(3))
      const file = `${folder}/take-${index + 1}-r${state.revisions.length}.mp4`
      const prompt = direction({ ...args, prompt: options.visualPrompt ?? args.prompt }, span, {
        beats, scene: options.scene, conditioned: Boolean(previous || args.continue_from || args.input_reference),
        guided: Boolean(motion), format: offer.prompt_format, change: replace && redo.prompt,
      })
      const next = state.segments[index + 1]
      const pin = !motion && replace && span.end === redo.end && next && offer.inputs?.last_frame
      const ending = pin ? file.replace(".mp4", "-end.png") : undefined
      if (pin) {
        if (!await valid(next)) throw new Error("The next segment is missing or has changed")
        const start = await ffmpegFrames({ file: path.join(root, next.file), at: [0], context, env, ffmpeg })
        if (!start?.frames) throw new Error("Cannot read the next segment's first frame")
        await writeResult(path.join(root, ending), (temp) => writeFile(temp, start.frames[0]))
      }
      if (!existing && await lstat(path.join(root, file)).then(() => true, () => false)) throw new Error("A segment file already exists. Use a different project name.")
      const take = motion ? await guidedTake(options, state.engine, span, previous, file, prompt) : await runTake({ ...options, projectRole: role, projectAdapters, args: { ...args, prompt, seconds, output: file, target: undefined, preset: settings.preset, engine: state.engine,
        shot: { plan: args.shot?.plan ?? project, camera: args.shot?.camera ?? (args.intent ? "Follow explicit camera requirements in the brief, otherwise free continuous framing" : "continuous with the previous framing"), ...(span.end === args.seconds && args.shot?.ends_on ? { ends_on: args.shot.ends_on } : {}) },
        input_reference: previous ? undefined : args.input_reference, references: previous ? undefined : args.references,
        continue_from: previous?.file ?? args.continue_from, localContinuation: !caps.gateway?.first_frame_from_video,
        last_frame: ending ?? (span.end === args.seconds ? args.last_frame : undefined) } })
      const media = await probe(found, path.join(root, file), { signal: context.abort })
      const length = media.video?.seconds ?? media.seconds
      if (!media.video || !(length >= seconds - 0.5 / (media.video.fps || 24)) || args.audio && !media.audio)
        throw new Error(`Segment ${index + 1} is short or missing a required stream. Inspect ${file}.`)
      state.segments[index] = { ...span, file, prompt, revision, seconds, length, audio: Boolean(media.audio), sha256: await fileHash(path.join(root, file)),
        execution: !motion && (take.requested_engine || take.engine || take.loras || take.adapter_mismatch) ? {
          engine: take.engine, requested_engine: take.requested_engine, loras: take.loras, requested_loras: take.requested_loras,
          loras_confirmed: take.loras_confirmed, adapter_mismatch: take.adapter_mismatch, loras_invalid: take.loras_invalid,
        } : undefined,
        job: take.job.id, shot: take.frames?.shot, seed: take.seed, size: take.size, fps: take.fps, source_range: take.source_range,
        reference: motion && previous ? file.replace(".mp4", "-start.png") : undefined, continues: previous?.file ?? args.continue_from, ending, warnings: take.gateway_warnings }
      delete state.cut
      generated.push(index + 1)
      if (state.pending && span.end === redo.end) delete state.pending
      await save()
      const held = await inspect(state.segments[index], false)
      if (held) return held
    }
    delete state.pending
    await save()
    const cached = await valid(state.cut)
    if (!cached) {
      const file = `${folder}/test-cut-r${state.revisions.length}.mp4`
      const cut = await runCompose({ ...options, continuous: continuous(), args: { output: file, task_id: args.task_id, frames: 8,
        audio: { mode: args.audio === false ? "mute" : "keep" }, clips: state.segments.map((item) => ({ file: item.file, end: item.seconds })) } })
      if (Math.abs(cut.seconds - args.seconds) > 0.1 || args.audio !== undefined && cut.sound !== args.audio) throw new Error("Assembled duration or audio differs from the request")
      state.cut = { file, sha256: await fileHash(path.join(root, file)), shot: cut.frames?.shot, seconds: cut.seconds, audio: cut.sound, joins: cut.cuts, sound: cut.sound_measured }
      await save()
    }
    const blocked = await inspect(state.cut, cached)
    if (blocked) return blocked
    await save()
    if (!await valid(state.cut)) throw new Error("The cut changed during review. Resume to reassemble and review it.")
    const warnings = [...state.segments, state.cut].flatMap((item) => [
      ...(item.warnings ?? []).map((what) => ({ file: item.file, what })),
      ...item.review.findings.filter((finding) => finding.status === "open").map((finding) => ({ file: item.file, what: finding.what, at: finding.at })),
    ])
    const deliver = async () => {
      if (!output) return { file: state.cut.file }
      const made = await resultPath(root, undefined, { extensions: [".mp4"], name: `cut-${randomUUID()}.mp4` })
      await copyFile(path.join(root, state.cut.file), made.file)
      const placed = await placeVideo({ ...options, made, asked: output, target: args.target, ready: check })
      return { file: placed.file, poster: placed.poster, warning: placed.warning }
    }
    return { ...summary(), status: "reviewed", published: Boolean(output), warnings, ...await deliver(), seconds: state.cut.seconds, audio: state.cut.audio, joins: state.cut.joins }
  })
}

const guided = { mode: "edit", previs: true }

async function guidedOffer(caps, motion, args, root, found, context) {
  const { editLimits } = await import("../video-edit/limits.js")
  const limits = editLimits(caps)
  if (!limits.modes.includes(guided.mode) || motion.control && !limits.controls.includes(motion.control) || !limits.range)
    throw new Error("Connect cannot confirm the planned motion control and frame limits")
  if (args.audio && !(await probe(found, path.join(root, motion.file), { signal: context.abort })).audio)
    throw new Error("The editor retains source audio. Supply a guide with sound or add the soundtrack during composition.")
  return { model: caps.model, seconds: { min: Math.ceil(caps.frames.min / caps.fps), max: Math.floor(caps.frames.max / caps.fps) } }
}

async function guidedTake(options, engine, span, previous, file, prompt) {
  const { runVideoEdit } = await import("../video-edit/run.js")
  const { args, motion, directory, context, env, ffmpeg } = options
  const image = previous ? file.replace(".mp4", "-start.png") : args.input_reference
  if (previous) {
    const frame = await ffmpegFrames({ file: path.join(directory, previous.file), last: true, context, env, ffmpeg })
    if (!frame?.frames) throw new Error("Cannot extract the previous guided frame")
    await writeResult(path.join(directory, image), (temp) => writeFile(temp, frame.frames[0]))
  }
  return runVideoEdit({ ...options, segment: { ...span, engine, preview: motion.preview }, args: {
    ...args, ...guided, control: motion.control, source_video: motion.file,
    references: [{ image, frame_index: 0 }], output: file, target: undefined, prompt,
    start_seconds: (motion.start_seconds ?? 0) + span.start, seconds: span.end - span.start,
  } })
}
