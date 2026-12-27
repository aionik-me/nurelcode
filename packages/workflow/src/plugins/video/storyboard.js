import { sceneOf } from "./direction.js"
import { randomUUID } from "node:crypto"
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { loadRegistry } from "../../registry.js"
import { shotTask } from "../../screenshots.js"
import { LIMITS, draftReason, featureQuestion, features, framePrompt, parseSequence, parseShotAnswer, planStoryboard, readStoryboard, sequenceQuestion, shotProblems, shotQuestion, stillPrompt, stillsFolder, updateStoryboard } from "../../storyboard.js"
import { CONTROLS, editLimits } from "../video-edit/limits.js"
import { findFFmpeg } from "../ffmpeg/install.js"
import { ffmpeg as runFFmpeg } from "../ffmpeg/run.js"
import { readImage, recordMedia } from "../media.js"

// workflow_storyboard: a film planned and drawn as stills before any video (src/storyboard.js keeps
// it). plan writes the story, look, cast and shots; draw draws each cast member's reference still and
// each shot's first and last frames with what backs the image plugin, from the cast's stills when the
// model takes reference pictures, a last frame as a change of the first when it redraws; review asks
// the vision model, shot by shot, whether each must-see thing is there and each cast member matches
// their still, then shows it the whole storyboard as one sheet to tell the story back, and records
// that sheet in /screens for the user; show says where it stands.

const UNSEEN = "Nothing here reads images, so nobody looked at the storyboard: show it to the user and ask them to check it."
// Stills drawn at once: the image model serves a few at a time and queues the rest.
const AT_ONCE = 2
// Shots on one storyboard sheet: more would be too small to read.
const SHEET_ROWS = 24
// Stills one draw draws unless its most says more: each is a billed picture, and redrawing one cast
// member redraws every frame drawn of them.
const DRAW_MOST = 12
// How long one draw or review may go on: no still or question starts after it, and those under way stop.
const DRAW_MS = 30 * 60000
// Questions one review puts to the vision model unless its most says more: each is a billed request,
// one per shot and one per look feature of up to three of its cast, so a long board asks hundreds.
const REVIEW_MOST = 80

/** The tool's description and arguments (main's). */
export function storyboardTool(z) {
  const shot = z.object({
    number: z.number().int().min(1).max(99).describe("Its number in the film, as workflow_video's shot.number"),
    beat: z.string().min(1).max(400).describe("What happens in the story in this shot (\"she overtakes the rival at the gate\")"),
    cast: z.array(z.string().max(60)).max(LIMITS.cast).describe("The cast members in it, by name").optional(),
    layout: z.string().min(1).max(600).describe("Stable spatial relationships and screen direction throughout the shot. Use start and end for positions that change.").optional(),
    start: z.string().min(1).max(800).describe("What its first frame shows: who is where, facing which way, framing and light"),
    end: z.string().min(1).max(800).describe("What its last frame shows, when the shot changes something (who is ahead now); absent for a shot that holds").optional(),
    camera: z.string().min(1).max(200).describe("\"static\" or the one camera move"),
    must_see: z.array(z.string().min(1).max(200)).min(1).max(LIMITS.mustSee).describe("What a viewer must see for the beat to read, each checkable by looking (\"the black boat is ahead at the start\", \"her boat is ahead at the end\")"),
    seconds: z.number().min(1).max(20).describe("How long the shot runs").optional(),
    studio: z.string().min(1).max(1000).describe("Project-relative Studio project.json for a 3D-directed shot. Its scene defines the frame count at 24 fps. Omit motion.").optional(),
    motion: z.object({
      control: z.enum(CONTROLS).describe("Only if offered by action studio. Use layout for staging or depth for spatial guidance. Omit for the editor default.").optional(),
      scene: z.string().min(1).max(1000).describe("Editable scene file in the project, such as a .blend or JSON scene. Changes require a fresh preview.").optional(),
      file: z.string().min(1).max(1000).describe("A project animation setting the timing and framing for this shot"),
      start_seconds: z.number().min(0).describe("Start of a segment in a longer guide. With this set, the shot length is a whole number of seconds. Otherwise use the complete guide.").optional(),
      beats: z.array(z.object({ at: z.number().min(0), action: z.string().min(1).max(200) })).min(1).max(12).describe("Actions in increasing seconds from this shot's start, including holds and camera cues"),
    }).describe("For precise movement, plan seconds and timed beats with a rough animation. Use action prepare to get the edit for this shot.").optional(),
    start_frame: z.string().max(1000).describe("An image in the project to use as its first frame instead of drawing one").optional(),
    end_frame: z.string().max(1000).describe("An image in the project to use as its last frame instead of drawing one").optional(),
  })
  return {
    description: "Storyboard a film before making any video of it: video models keep a character, vehicle or place only as far as the picture a shot starts from shows it, so a film whose shots are made from words alone drifts from shot to shot and loses its story. "
      + "action plan writes the storyboard: the story, the style, the cast (every character, vehicle or prop that comes back, with its look in words) and each shot as a beat with its first frame, its last frame when the shot changes something, its camera and what must be seen. "
      + "action draw draws each cast member's reference still, then each shot's frames from those stills (the image model gets the stills when it takes reference pictures, and draws a last frame as a change of the first when it can); give redraw to draw some again, with change to say what to fix. An image model that takes no reference pictures draws the cast from words, and then the storyboard is a draft that cannot go to video: say so to the user. "
      + "action review has the vision model check each shot's frames (each must-see thing, each cast member against their still) and tell the story back from the whole storyboard, which shows in /screens: compare its telling with your beats, redraw what fails, then show the user the storyboard and ask them to approve it before any video. "
      + "Prefer an editable 3D scene for precise motion and continuity. Use action studio with the film name and no number to check local availability, gateway controls and frame limits. If nurel-studio is installed locally, set studio to the shot project JSON (scene, style and action file paths, seed, restyle or vace lane, tracking box and layers). Use action studio with number, first through preview. Wait for the user to approve the poses in /screens before painting and the painted guide before producing. Track and finish only the selected shot. Never invoke a private worker directly. "
      + "For a shot with motion, use action preview with its number to place a local rough cut in /screens. Wait for the user to approve that preview before generating. Action prepare returns the guide check and workflow_video_edit arguments without submitting a job. Check the rough animation first. Make other shots with workflow_video with shot.plan and shot.number: it starts from the shot's frames, and its review checks the cast and the must-see list. action show says where the storyboard stands.",
    args: {
      action: z.enum(["plan", "draw", "review", "show", "prepare", "preview", "studio"]),
      through: z.enum(["preview", "render", "paint", "produce", "track", "finish"]).describe("Studio stage to stop after. Defaults to preview.").optional(),
      number: z.number().int().min(1).max(99).describe("The shot number for preview or prepare").optional(),
      plan: z.string().min(1).max(80).describe("The film's name, the same as every take's shot.plan"),
      story: z.string().min(1).max(2000).describe("plan: what happens, in a few sentences").optional(),
      style: z.string().min(1).max(600).describe("plan: the film's look for every still (location, medium, palette, light, lens and framing language), such as \"anime, neon noir, rain at night\"").optional(),
      size: z.string().regex(/^\d{2,4}x\d{2,4}$/).describe("plan: the size the stills are drawn at, the video's (1280x720)").optional(),
      cast: z.array(z.object({
        name: z.string().min(1).max(60).describe("A short name used in shots (\"Kira\", \"Kira's boat\")"),
        look: z.string().min(1).max(600).describe("What identifies it, as comma-separated features each checked on its own (\"short black bob, violet eyes, scar over the left brow, magenta racing suit\"; a vehicle's shape, colour and markings); never its expression or pose, which change from shot to shot"),
        still: z.string().max(1000).describe("An image in the project to use as its reference still instead of drawing one").optional(),
      })).max(LIMITS.cast).describe("plan: the characters, vehicles and props that come back").optional(),
      shots: z.array(shot).min(1).max(LIMITS.shots).describe("plan: every shot in order").optional(),
      redraw: z.array(z.object({
        cast: z.string().max(60).describe("A cast member whose still to draw again").optional(),
        shot: z.number().int().min(1).max(99).describe("A shot whose frames to draw again").optional(),
        which: z.enum(["start", "end"]).describe("Only that frame of the shot").optional(),
        change: z.string().min(1).max(600).describe("What to fix; with a model that redraws, the still is changed and the rest kept").optional(),
      })).max(LIMITS.shots).describe("draw: stills to draw again; without it, draw draws only what has none").optional(),
      most: z.number().int().min(1).max(LIMITS.shots * 16).describe(`draw: the most stills this call may draw (each is billed), ${DRAW_MOST} unless given; review: the most questions it may put to the vision model (each is billed), ${REVIEW_MOST} unless given. A call that needs more is refused with its count before anything is asked`).optional(),
    },
  }
}

/** One workflow_storyboard call in main's project (workspace). Resolves what the tool returns. */
export async function runStoryboard({ workspace, args, context = {}, machine, registry, agent = context.agent ?? null, native = false, env = process.env, transport = fetch, ffmpeg = findFFmpeg, reader, deadline = Date.now() + DRAW_MS }) {
  // The storyboard, its stills and the takes made from them are main's project's (its workspace).
  const directory = workspace
  if (args?.action === "plan") {
    for (const file of [...(args.cast ?? []).map((member) => member.still), ...(args.shots ?? []).flatMap((shot) => [shot.start_frame, shot.end_frame])].filter(Boolean)) await readImage(directory, file)
    const board = await planStoryboard(workspace, args)
    if (board.shots.some((shot) => shot.studio)) return { storyboard: overview(board), next: "Use action studio with the shot number for a local three-pose preview. Ask the user to review it in /screens." }
    return { storyboard: overview(board), next: board.shots.some((shot) => shot.motion)
      ? "Use action preview with the guided shot number. Show the rough clip to the user in /screens for approval. Then supply its first frame and use action prepare."
      : "Draw it: workflow_storyboard action draw. It draws the cast's stills first, then each shot's frames from them." }
  }
  if (args?.action === "studio" && args.number === undefined) {
    const { studioGuide } = await import("./studio-project.js")
    const local = await studioGuide(workspace, env)
    if (!registry) return local
    const { connectRole } = await import("../connect.js")
    const role = await connectRole(await loadRegistry(registry, workspace), "video-edit", { env, transport, signal: context.abort, recheck: true, requireFresh: true })
    const offer = role.capabilities
    if (!offer) return { ...local, gateway: { confirmed: false }, ...(!local.installed ? { next: "No current @video-edit offer confirmed. Check Nurel Connect before planning a guided render." } : {}) }
    const limits = editLimits(offer)
    return { ...local, gateway: {
      confirmed: true, modes: limits.modes, controls: limits.controls, range: limits.range,
      references: { max: limits.count, frame_index: limits.pins, unpinned: offer.inputs?.references?.unpinned },
      source: { formats: offer.inputs?.source?.formats, max_bytes: offer.inputs?.source?.max_bytes },
      size: offer.size, analysis: offer.gateway?.analysis,
    } }
  }
  const board = await readStoryboard(workspace, args?.plan)
  if (!board) throw new Error(`There is no storyboard for "${args?.plan}": write it first with action plan`)
  if (["preview", "prepare", "studio"].includes(args.action)) {
    const shot = board.shots.find((item) => item.number === args.number)
    if (shot?.studio) {
      const { runStudio } = await import("./studio.js")
      return runStudio({ workspace, board, shot, args, context, machine, registry, agent, native, env, ffmpeg, deadline })
    }
    if (args.action === "studio") throw new Error("Choose a shot number with a Studio project")
    if (!shot?.motion) throw new Error("Choose a shot number with a motion guide in this storyboard")
    const { renderPreview, previewState } = await import("./preview.js")
    if (args.action === "preview") return renderPreview({ workspace, board, shot, context, machine, env, ffmpeg, deadline, agent })
    return { ...prepare(board, shot), preview: await previewState(workspace, shot) }
  }
  if (args.action === "show") return { storyboard: overview(board) }
  if (args.action === "draw" && (board.shots.every((shot) => shot.studio) || args.redraw?.some((item) => board.shots.some((shot) => shot.studio && item.shot === shot.number))))
    throw new Error("Use workflow_storyboard action studio for 3D shots. Check the poses in /screens before painting.")
  if (args.action === "draw") return draw({ workspace, directory, board, args, context, registry, env, transport, deadline })
  if (args.action === "review") return review({ workspace, directory, board, args, context, registry, agent, native, env, transport, ffmpeg, reader, deadline })
  throw new Error("action is plan, draw, review, show, preview, studio or prepare")
}

// Build a single take from the current plan. No images, uploads or model jobs
// are needed to inspect the instructions or to revise a neighbouring shot.
function prepare(board, shot) {
  const motion = shot.motion
  const beats = motion.beats.map((item) => `${item.at}s — ${item.action}`).join("\n")
  const scene = sceneOf(board, shot)
  const timing = `${shot.beat}. Camera movement is ${shot.camera}. Follow the source timing and positions over ${shot.seconds} seconds.\n${beats}`
  const range = motion.start_seconds === undefined ? {} : { start_seconds: motion.start_seconds, seconds: shot.seconds }
  const check = { file: motion.file, intent: [
    motion.start_seconds === undefined ? "" : `Check the segment starting at ${motion.start_seconds}s. Beat times are relative to that start.`,
    shot.camera, ...motion.beats.map((item) => `${item.at}s — ${item.action.slice(0, 110)}`), shot.beat,
  ].filter(Boolean).join("\n").slice(0, 2000) }
  const draft = draftReason(board)
  if (draft || !shot.frames.start) return { workflow_video_check: check, needs: draft || "Draw or supply the first frame of this shot for its appearance." }
  return { workflow_video_check: check, workflow_video_edit: {
    mode: "edit", previs: true, source_video: motion.file, ...(motion.control ? { control: motion.control } : {}), ...range, references: [{ image: shot.frames.start, frame_index: 0 }],
    shot: { plan: board.plan, number: shot.number, camera: shot.camera, ...(shot.end ? { ends_on: shot.end.slice(0, 400) } : {}) },
    prompt: `${timing}\nMatch the first reference for appearance. ${[scene.look, scene.subjects, scene.layout].filter(Boolean).join(". ")}\n${shot.must_see.join(". ")}`,
  } }
}

// The stills the storyboard lacks, or those redraw names, drawn: the cast first, as the frames are drawn from their stills.
async function draw({ workspace, directory, board, args, context, registry, env, transport, deadline }) {
  const { drawStill, imageAbilities, imageBacking } = await import("../image/run.js")
  const loaded = await loadRegistry(registry, workspace)
  const backing = await imageBacking(loaded, { env, transport, signal: context.abort })
  if (backing.missing) throw new Error(`Nothing draws images now, so the storyboard cannot be drawn. ${backing.missing} Tell the user; meanwhile stills can be given in plan (a cast member's still, a shot's start_frame and end_frame).`)
  const abilities = await imageAbilities(backing, { env, transport, signal: context.abort })
  const redraw = args.redraw ?? []
  for (const item of redraw) {
    if (item.cast && !board.cast.some((member) => member.name.toLowerCase() === item.cast.toLowerCase())) throw new Error(`redraw names ${item.cast}, who is not in the cast`)
    if (item.shot !== undefined && !board.shots.some((shot) => shot.number === item.shot)) throw new Error(`redraw names shot ${item.shot}, which is not in the storyboard`)
  }
  const asked = (member) => redraw.find((item) => item.cast?.toLowerCase() === member.name.toLowerCase())
  // The count is known before anything is drawn: the cast stills, then the frames that lack one, that
  // redraw names, or that show a cast member drawn again.
  const cast = board.cast.filter((member) => !member.still || asked(member))
  const most = args.most ?? DRAW_MOST
  const count = cast.length + framesWanted(board, redraw, new Set(cast.map((member) => member.name))).length
  if (count > most) throw new Error(`Not drawn: this draw needs ${count} stills (${cast.length} cast still${cast.length === 1 ? "" : "s"} and ${count - cast.length} frame${count - cast.length === 1 ? "" : "s"}, each billed), more than the ${most} one call draws. `
    + `Tell the user the count, then draw with most: ${count}, or redraw fewer (a cast member drawn again redraws every frame drawn of them).`)
  // A refusal for want of credit or permission stops the draw, as does its time limit or a stop.
  const halt = { signal: AbortSignal.any([AbortSignal.timeout(Math.max(0, deadline - Date.now())), ...(context.abort ? [context.abort] : [])]), service: "the image service", undone: "not drawn" }
  const folder = stillsFolder(board.plan)
  const save = async (name, image) => {
    const relative = path.join(folder, `${name}-${randomUUID().slice(0, 6)}.${image.type.extension}`)
    await import("node:fs/promises").then((fs) => fs.mkdir(path.join(directory, folder), { recursive: true }))
    await writeFile(path.join(directory, relative), image.bytes, { mode: 0o644 })
    return relative
  }
  const drawn = []
  const failed = []
  // The cast's stills.
  context.metadata?.({ title: `Storyboard: drawing ${count} still${count === 1 ? "" : "s"} (${cast.length} of the cast) with ${backing.label}` })
  const stills = await pool(cast, async (member) => {
    const change = asked(member)?.change
    const old = member.still && change && abilities.edit ? await readImage(directory, member.still).catch(() => undefined) : undefined
    const prompt = old ? `The same picture; change only this: ${change}` : `${stillPrompt(board, member)}${change ? ` ${change}` : ""}`
    const image = await drawStill({ loaded, backing, abilities, prompt, size: board.size, ...(old ? { edit: old } : {}), env, transport, signal: halt.signal, workspace })
    return { member, still: await save(`cast-${member.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 30)}`, image), prompt }
  }, failed, (member) => `cast ${member.name}`, halt)
  const restilled = new Set(stills.map((item) => item.member.name))
  const restilledBoard = await updateStoryboard(workspace, board.plan, (next) => {
    // A storyboard planned again meanwhile may have dropped one: what is still there gets its still.
    for (const item of stills) {
      // Only while it is still the one drawn: same look, same style.
      const member = next.cast.find((each) => each.name === item.member.name && each.look === item.member.look && each.still === item.member.still) && next.style === board.style
        ? next.cast.find((each) => each.name === item.member.name) : undefined
      if (member) Object.assign(member, { still: item.still, drawn: { at: Date.now(), by: backing.label, prompt: item.prompt.slice(0, 1000) } })
    }
  })
  drawn.push(...stills.map((item) => `${item.member.name}: ${item.still}`))
  // The shots' frames, within what is left of most: a storyboard planned again meanwhile may lack more.
  const wanted = framesWanted(restilledBoard, redraw, restilled).slice(0, Math.max(0, most - cast.length))
  context.metadata?.({ title: `Storyboard: drawing ${wanted.length} frame${wanted.length === 1 ? "" : "s"} with ${backing.label}` })
  // A first frame before its last: the last may be drawn as a change of it.
  const firsts = await pool(wanted.filter((item) => item.which === "start"), (item) => drawFrame({ ...item, board: restilledBoard, directory, abilities, drawStill, loaded, backing, env, transport, signal: halt.signal, save }), failed, (item) => `shot ${item.shot?.number} start`, halt)
  const started = await record(workspace, board.plan, firsts, backing)
  // A shot planned away meanwhile, or planned again to hold, has no last frame to draw.
  const ends = wanted.filter((item) => item.which === "end").flatMap((item) => {
    const shot = started.shots.find((each) => each.number === item.shot.number)
    if (shot?.end) return [{ ...item, shot }]
    failed.push(`shot ${item.shot.number} end: not drawn, as the shot was planned ${shot ? "to hold" : "away"} meanwhile`)
    return []
  })
  const lasts = await pool(ends, (item) => drawFrame({ ...item, board: started, directory, abilities, drawStill, loaded, backing, env, transport, signal: halt.signal, save }), failed, (item) => `shot ${item.shot?.number} end`, halt)
  const current = await record(workspace, board.plan, lasts, backing)
  // A still drawn here that the storyboard no longer names (drawn again, or planned away meanwhile) is
  // removed; a picture the user gave lies outside the storyboard's folder and always stays.
  const named = new Set([...current.cast.map((member) => member.still), ...current.shots.flatMap((shot) => Object.values(shot.frames))])
  await Promise.all([...board.cast.map((member) => member.still), ...board.shots.flatMap((shot) => Object.values(shot.frames))]
    .filter((file) => typeof file === "string" && !named.has(file) && file.startsWith(`${folder}${path.sep}`)).map((file) => rm(path.join(directory, file), { force: true })))
  drawn.push(...[...firsts, ...lasts].map((item) => `shot ${item.number} ${item.which}: ${item.file}`))
  const draft = draftReason(current)
  const how = [abilities.references ? `from the cast's stills (the model takes up to ${abilities.references} reference pictures)` : "from words alone: this image model takes no reference pictures, so a cast member can look different from frame to frame",
    abilities.edit ? "last frames as a change of the first" : ""].filter(Boolean).join("; ")
  return { drawn, ...(failed.length ? { failed } : {}), ...(halt.reason ? { stopped: halt.reason } : {}), drawnBy: backing.label, how, storyboard: overview(current),
    ...(draft ? { draft } : {}),
    next: halt.reason ? `The draw stopped: ${halt.reason} Tell the user before drawing again.` : failed.length ? "Draw again what failed (action draw draws what has no still), then review." : draft ? "This storyboard is a draft: it cannot go to video (workflow_video refuses its shots) until its frames show the cast from their stills. Review it and show the user the sheet; tell them the image model takes no reference pictures. Frames given in plan (start_frame, end_frame) or drawn again by a model that takes the stills replace these." : "Review it: workflow_storyboard action review." }
}

// One frame of a shot drawn: from the stills of up to as many of its cast as the model takes, a last
// frame as a change of its first when the model redraws and nothing asks to draw it afresh.
async function drawFrame({ shot, which, change, board, directory, abilities, drawStill, loaded, backing, env, transport, signal, save }) {
  const cast = board.cast.filter((member) => shot.cast.includes(member.name) && member.still).slice(0, abilities.references)
  const references = await Promise.all(cast.map((member) => readImage(directory, member.still)))
  const first = which === "end" && abilities.edit && shot.frames.start ? await readImage(directory, shot.frames.start).catch(() => undefined) : undefined
  // A frame drawn again with a change, by a model that redraws: the old frame changed, the rest kept.
  const old = change && abilities.edit && shot.frames[which] ? await readImage(directory, shot.frames[which]).catch(() => undefined) : undefined
  const source = old ?? first
  const prompt = old ? `The same picture; change only this: ${change}${cast.length ? ` Keep ${cast.map((member, index) => `${member.name} exactly as in reference picture ${index + 1}`).join(", ")}.` : ""}`
    : `${framePrompt(board, shot, which, { references: cast, edit: Boolean(first) })}${change ? ` ${change}` : ""}`
  const image = await drawStill({ loaded, backing, abilities, prompt, size: board.size, references, ...(source ? { edit: source } : {}), env, transport, signal, workspace: directory })
  // A frame showing any cast member drawn without their still: the storyboard is a draft (draftReason).
  const fromWords = shot.cast.length > references.length
  return { number: shot.number, which, basis: frameBasis(board, shot), file: await save(`shot-${String(shot.number).padStart(2, "0")}-${which}`, image), prompt, ...(fromWords ? { fromWords } : {}) }
}

// Frames drawn, recorded on their shots: a shot drawn again loses its review.
function record(workspace, plan, frames, backing) {
  return updateStoryboard(workspace, plan, (next) => {
    for (const item of frames) {
      // A shot planned again meanwhile (another beat, cast or look) keeps what it has: this frame shows the old one.
      const shot = next.shots.find((each) => each.number === item.number)
      if (!shot || frameBasis(next, shot) !== item.basis) continue
      shot.frames = { ...shot.frames, [item.which]: item.file }
      shot.drawn = { ...shot.drawn, [item.which]: { at: Date.now(), by: backing.label, prompt: item.prompt.slice(0, 1000), ...(item.fromWords ? { fromWords: true } : {}) } }
      delete shot.review
    }
    delete next.review
  })
}

// The frames a draw wants: those without one, those redraw names, and those showing a member of
// restilled (cast drawn again) that were drawn here. A frame the user gave stays unless redraw names it.
function framesWanted(board, redraw, restilled) {
  return board.shots.flatMap((shot) => {
    if (shot.studio) return []
    const asks = redraw.filter((item) => item.shot === shot.number)
    const restill = shot.cast.some((name) => restilled.has(name))
    return ["start", ...shot.end ? ["end"] : []].filter((which) => !shot.frames[which] || (restill && shot.drawn?.[which]) || asks.some((item) => !item.which || item.which === which))
      .map((which) => ({ shot, which, change: asks.find((item) => !item.which || item.which === which)?.change }))
  })
}

// work(item) for each item, AT_ONCE at a time; one that fails goes to failed (named by name(item)), the
// rest go on. A draw's or review's halt stops them: its signal (its time limit or a stop), or a refusal
// for want of credit or permission by halt.service, which every later request would meet too;
// halt.reason says which, and what was never started goes to failed as halt.undone.
async function pool(items, work, failed, name, halt) {
  const results = []
  const queue = [...items]
  const stopped = () => {
    if (halt?.signal.aborted) halt.reason ??= halt.signal.reason?.name === "TimeoutError" ? "its time limit passed." : "it was stopped."
    return halt?.reason
  }
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, queue.length) }, async () => {
    while (queue.length && !stopped()) {
      const item = queue.shift()
      await work(item).then((result) => results.push(result), (error) => {
        failed.push(`${name(item)}: ${error.message.slice(0, 300)}`)
        if (halt && ([402, 403].includes(error.status) || /quota|credit|billing|payment/i.test(`${error.code ?? ""} ${error.message}`)))
          halt.reason ??= `${halt.service} refused ${name(item)} (${error.status ?? error.code ?? "for want of credit"}), so nothing more was asked of it.`
      })
    }
  }))
  if (stopped()) failed.push(...queue.map((item) => `${name(item)}: ${halt.undone}, as ${halt.reason}`))
  return results
}

// What a shot's frame is drawn from: its words, camera and cast, the cast's looks and stills, the style.
// and the frames it had (the first a last frame is drawn from, the one it replaces).
const frameBasis = (board, shot) => JSON.stringify([board.style, shot.layout, shot.beat, shot.start, shot.end, shot.camera, shot.cast, shot.frames,
  board.cast.filter((member) => shot.cast.includes(member.name)).map((member) => [member.name, member.look, member.still])])

// What a shot's review asked: its must-see things, and its cast's names, looks and stills.
const askedOf = (shot, references) => JSON.stringify([shot.must_see, shot.cast, references.map((member) => [member.name, member.look, member.still])])
// Every shot's number and frames, in order.
const framesOf = (board) => JSON.stringify(board.shots.map((shot) => [shot.number, shot.frames]))

// Each shot's frames checked, then the whole storyboard told back from one sheet, recorded in /screens.
async function review({ workspace, directory, board, args, context, registry, agent, native, env, transport, ffmpeg, reader: given, deadline }) {
  const missing = board.shots.filter((shot) => !shot.frames.start).map((shot) => shot.number)
  if (missing.length) throw new Error(`Shot${missing.length > 1 ? "s" : ""} ${missing.join(", ")} ha${missing.length > 1 ? "ve" : "s"} no first frame yet: draw first (action draw)`)
  const { visionReader } = await import("../../app-shot.js")
  // A caller whose own model sees images looks at the sheet itself; given: a reader a test stands in.
  const reader = native ? undefined : given ?? await visionReader({ registry, workspace, env }).catch(() => undefined)
  // Each shot's must-see things in one question, and each cast feature in its own, AT_ONCE at a time:
  // the vision model serves few at once, and a burst would only queue behind them.
  const relative = (file) => path.relative(workspace, path.join(directory, file))
  const questions = reader ? board.shots.flatMap((shot) => {
    const frames = [shot.frames.start, ...shot.frames.end ? [shot.frames.end] : []].map(relative)
    const references = board.cast.filter((member) => shot.cast.includes(member.name) && member.still).slice(0, 3)
    return [{ shot, question: shotQuestion(shot), pictures: frames },
      ...references.flatMap((member) => features(member.look).map((feature, index) => ({ shot, member, index, question: featureQuestion(shot, member, feature), pictures: [...frames, relative(member.still)] })))]
  }) : []
  // The count is known before anything is asked: every question is a billed request.
  const most = args.most ?? REVIEW_MOST
  if (questions.length > most) throw new Error(`Not reviewed: this review asks the vision model ${questions.length} questions (one per shot and one per look feature of its cast, each billed), more than the ${most} one call asks. `
    + `Tell the user the count, then review with most: ${questions.length}.`)
  context.metadata?.({ title: `Storyboard: checking ${board.shots.length} shots${reader ? ` with ${reader.model}, ${questions.length} question${questions.length === 1 ? "" : "s"}` : ""}` })
  // A refusal for want of credit or permission stops the review, as does its time limit or a stop.
  const halt = { signal: AbortSignal.any([AbortSignal.timeout(Math.max(0, deadline - Date.now())), ...(context.abort ? [context.abort] : [])]), service: "the vision model", undone: "not asked" }
  const failures = []
  const answers = await pool(questions, async (item) => ({ ...item, answer: await reader.ask(item.question, item.pictures, transport, halt.signal, { brief: true }) }), failures, (item) => `shot ${item.shot?.number}`, halt)
  const checked = reader ? board.shots.map((shot) => {
    const failed = failures.find((line) => line.startsWith(`shot ${shot.number}:`))
    if (failed) return { number: shot.number, error: failed.slice(failed.indexOf(":") + 2, 200) }
    const references = board.cast.filter((member) => shot.cast.includes(member.name) && member.still).slice(0, 3)
    // The answers as one shot's lines: its SEE lines, and each feature's as LOOK name n.
    const text = answers.filter((item) => item.shot === shot).map((item) => item.member ? String(item.answer).split("\n").filter((line) => /LOOK\s*:/i.test(line)).slice(0, 1)
      .map((line) => `LOOK ${item.member.name} ${item.index + 1}: ${line.slice(line.search(/LOOK\s*:/i)).replace(/^LOOK\s*:/i, "").trim()}`).join("\n") : String(item.answer)).join("\n")
    // What the questions asked, so a review is kept only while the shot still asks the same.
    return { number: shot.number, asked: askedOf(shot, references), review: { at: Date.now(), by: reader.model, frames: shot.frames, stills: references.map((member) => member.still), ...parseShotAnswer(text, shot, references) } }
  }) : []
  context.metadata?.({ title: "Storyboard: telling the story back from its sheet" })
  const sheetFrames = framesOf(board)
  // A stopped review asks nothing more, the sheet's telling included.
  const sheet = halt.reason ? { error: `the review stopped: ${halt.reason}` } : await storySheet({ directory, board, env, ffmpeg, signal: context.abort })
  const owner = await shotTask(workspace, { sessionID: context.sessionID, directory })
  const shown = sheet.picture ? await recordMedia({ workspace, frames: [sheet.picture], kind: "image", owner, context, agent, registry, native, unseen: UNSEEN, question: sequenceQuestion(sheet.shots),
    fields: { title: `Storyboard: ${board.plan}`, storyboard: board.plan, prompt: board.story.slice(0, 2000) } }) : undefined
  const told = shown?.description ? parseSequence(shown.description) : { narration: [], breaks: [] }
  const current = await updateStoryboard(workspace, board.plan, (next) => {
    // A review counts only for the pictures it saw: a shot drawn again (or gone) since keeps none.
    for (const item of checked) {
      const shot = next.shots.find((each) => each.number === item.number)
      const stills = next.cast.filter((member) => shot?.cast.includes(member.name) && member.still).slice(0, 3).map((member) => member.still)
      const references = next.cast.filter((member) => shot?.cast.includes(member.name) && member.still).slice(0, 3)
      if (item.review && shot && JSON.stringify(shot.frames) === JSON.stringify(item.review.frames) && stills.join("|") === item.review.stills.join("|")
        && askedOf(shot, references) === item.asked) shot.review = item.review
    }
    // The sheet's telling counts only for the shots and frames it showed.
    if (framesOf(next) === sheetFrames) next.review = { at: Date.now(), ...(shown?.shot ? { sheet: shown.shot } : {}), ...(reader ? { by: reader.model } : {}), narration: told.narration, breaks: told.breaks }
  })
  const problems = current.shots.map((shot) => ({ shot: shot.number, beat: shot.beat, problems: shotProblems(shot) })).filter((item) => item.problems.length)
  return {
    shots: current.shots.map((shot) => {
      const failed = checked.find((item) => item.number === shot.number)?.error
      return `shot ${shot.number} (${shot.beat}): ${failed ? `not checked (${failed})` : !shot.review ? "not checked" : shotProblems(shot).length ? shotProblems(shot).join("; ") : "every must-see thing is there and the cast match their stills"}`
    }),
    ...(told.narration.length ? { told_back: told.narration, compare: "Each line is what the vision model saw happen, not told the story: where one does not tell that shot's beat, the storyboard does not either." } : {}),
    ...(told.breaks.length ? { breaks: told.breaks } : {}),
    ...(shown ? { sheet: shown } : { sheet: `Not shown: ${sheet.error}` }),
    ...(reader || native ? {} : { warning: UNSEEN }),
    ...(halt.reason ? { stopped: halt.reason } : {}),
    next: halt.reason ? `The review stopped: ${halt.reason} Tell the user before reviewing again.` : draftReason(current) ? "This storyboard is a draft: it cannot go to video (workflow_video refuses its shots) until its frames show the cast from their stills. Review it and show the user the sheet; tell them the image model takes no reference pictures. Frames given in plan (start_frame, end_frame) or drawn again by a model that takes the stills replace these."
      : problems.length || told.breaks.length
      ? "Redraw what fails (action draw with redraw and change), then review again. When it holds, show the user the storyboard in /screens and ask them to approve it before making any video."
      : "Show the user the storyboard in /screens and ask them to approve it, or what to change, before making any video. Then make each shot with workflow_video, shot.plan and shot.number: it starts from the shot's frames.",
  }
}

/**
 * The storyboard as one picture for the user and the vision model: a row per shot, its first frame
 * then its last (black when it holds), each labelled with its number when FFmpeg has a font, the first SHEET_ROWS shots.
 * { picture, shots (those on it) } or { error }.
 */
export async function storySheet({ directory, board, env = process.env, ffmpeg = findFFmpeg, signal }) {
  const found = await ffmpeg({ env }).catch(() => undefined)
  if (!found) return { error: "NurelCode's FFmpeg puts the storyboard on one sheet, and it is not set up here (nurelcode plugin add ffmpeg)" }
  const scratch = await mkdtemp(path.join(tmpdir(), "nurel-storyboard-"))
  try {
    if (found.fonts?.bold) await copyFile(found.fonts.bold, path.join(scratch, "font.ttf"))
    const shots = board.shots.slice(0, SHEET_ROWS)
    const cells = shots.flatMap((shot) => [{ file: shot.frames.start, label: `${shot.number} first` }, { file: shot.frames.end, label: `${shot.number} last` }])
    const inputs = cells.flatMap((cell) => cell.file ? ["-i", path.join(directory, cell.file)] : ["-f", "lavfi", "-i", "color=c=black:s=480x270:d=1"])
    const label = (text) => found.fonts?.bold ? `,drawtext=fontfile=font.ttf:text='${text}':x=8:y=8:fontsize=22:fontcolor=white:box=1:boxcolor=black@0.7:boxborderw=4` : ""
    const scaled = cells.map((cell, index) => `[${index}:v]scale=480:270:force_original_aspect_ratio=decrease,pad=480:270:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1${label(cell.label)}[c${index}]`)
    const rows = shots.map((_, row) => `[c${row * 2}][c${row * 2 + 1}]hstack=inputs=2:shortest=1[r${row}]`)
    const stacked = shots.length > 1 ? `${shots.map((_, row) => `[r${row}]`).join("")}vstack=inputs=${shots.length}[out]` : "[r0]null[out]"
    await runFFmpeg(found, [...inputs, "-filter_complex", [...scaled, ...rows, stacked].join(";"), "-map", "[out]", "-frames:v", "1", "-update", "1", "-y", "sheet.png"], { cwd: scratch, timeoutMs: 120000, signal })
    return { picture: await readFile(path.join(scratch, "sheet.png")), shots }
  } catch (error) {
    signal?.throwIfAborted()
    return { error: `the sheet could not be made: ${error.message.slice(0, 300)}` }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

// Where the storyboard stands, for the agent: the cast's stills, each shot's frames and review.
function overview(board) {
  return {
    plan: board.plan,
    ...(board.shots.some((shot) => shot.studio) ? { studio: board.shots.filter((shot) => shot.studio).map((shot) => ({ number: shot.number, project: shot.studio, stages: Object.keys(shot.stages ?? {}) })) } : {}),
    ...(board.shots.some((shot) => shot.motion) ? { guides: board.shots.filter((shot) => shot.motion).map((shot) => ({ number: shot.number, seconds: shot.seconds, ...shot.motion })) } : {}),
    cast: board.cast.map((member) => `${member.name}: ${member.still ?? "no still yet"}`),
    ...(draftReason(board) ? { draft: `${draftReason(board)}: a draft, which cannot go to video` } : {}),
    shots: board.shots.map((shot) => `shot ${shot.number} (${shot.beat}): first frame ${shot.frames.start ?? "not drawn"}${shot.end ? `, last frame ${shot.frames.end ?? "not drawn"}` : ""}; ${!shot.review ? "not reviewed" : shotProblems(shot).length ? `fails: ${shotProblems(shot).join("; ")}` : "passes its review"}`),
    ...(board.review ? { reviewed: new Date(board.review.at).toISOString(), ...(board.review.sheet ? { sheet: board.review.sheet } : {}), ...(board.review.breaks.length ? { breaks: board.review.breaks } : {}) } : {}),
  }
}
