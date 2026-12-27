import { lstat, readFile } from "node:fs/promises"
import path from "node:path"
import { loadRegistry, resolveModel } from "./registry.js"
import { askMain, callSpecialist } from "./endpoints.js"
export { gatewayVision } from "./vision.js"
import { gatewayRole, visionBacking, visionIdentity } from "./vision.js"
import { GRID, framesFile, measureFrame, positionPairs, toGrid } from "./vision-frame.js"
import { timedFetch, withTimeout } from "./timeout-signal.js"
import { viewApp } from "./app-view.js"
import { againstInputs, frameBinding, frameTime, traceInputs } from "./motion-captions.js"
import { AS_SEEN, SCENE_ONLY, saveFrames, saveSidecar } from "./screenshots.js"
import { MOTION_SPEC_BYTES, SETTINGS_FILE, motionPointer, readMotionSpec, readSettings } from "./test-tiers.js"
import { withBrowser } from "./plugins/browser/install.js"

const QUESTION = "This is a screenshot of a web app under development. Describe what is actually rendered: is the main scene or content visible, or is the page blank, black or broken? Check the primary action, visual hierarchy, legibility, contrast, clipping, occlusion and error or empty states. Identify visible evidence and location. Never infer successful interaction from appearance alone."
const UNSEEN = "Nothing here reads images: main's model takes no image input and no vision helper was added. Open the screenshot yourself, or ask the user to turn on image input for a model that has it (nurelcode model vision PROVIDER/ALIAS on) or to add an image reader (nurelcode plugin add vision)."
// What the vision helper is told about a scene-only picture.
const SCENE_QUESTION = { both: " The last picture is the same view taken just before, with the app's overlays (HUD, panels, debug text) hidden: judge the scene's models and materials from it, the UI from the others.",
  scene: " The app's overlays (HUD, panels, debug text) are hidden: only the scene shows." }
// Put before an agent's question: a shot that does not show what it asks about answers nothing, and a
// literal "no" to it reads as a pass. parseSubject reads the fixed first line.
const RELEVANCE = "Start with one line, exactly \"Subject: visible\", \"Subject: partly visible\" or \"Subject: not in view\": whether what the question below asks about is in this shot and framed well enough to answer. If it is not in view, say what the shot shows instead and do not answer the question as if it were."
// What the describer reports beside the question: an agent asks about what it changed, and a shot
// that shows something else broken would otherwise pass without a word about it.
const OTHER = {
  page: "Then, beyond the question, list anything else that looks wrong: broken or overlapping layout, cut-off or unreadable text, low contrast, obscured controls, missing images or icons, blank or black areas. Distinguish visible defects from behavior that needs an interaction test. If nothing does, say \"Other problems: none\".",
  scene: "Then, beyond the question, list anything else that looks wrong in the scene: objects without a contact shadow (they read as floating), parts detached, bent, misaligned or missing (struts, wheels, propeller), stretched, blurry, low-resolution or plainly repeating textures, flickering or overlapping surfaces, lighting or exposure that hides detail, and anything at the wrong scale for its surroundings. If nothing does, say \"Other problems: none\".",
}
// The physical lens for 3D, canvas and game scenes: how the scene would behave, not only how it looks.
const PHYSICAL = "This is a 3D or interactive scene: also check its physical plausibility and report only real findings, in one short block, each with its location and your confidence: objects floating or sunk (wheels, feet, bases off the ground), parts passing through walls, floors or each other, a vehicle or character that cannot fit through the opening it must use (wingspan against door width), scale wrong against doors, people or vehicles, missing support, obstacles blocking a movement path (doors, taxiways, walkways, exits), the camera clipping into geometry, and the subject hidden behind something."
// The one request that measures a describer's position frame (describeShot): one that cannot answer
// it in this time leaves its positions unverified for a day, and delays no shot longer.
const FRAME_MS = 60000
// What a 3D shot without the page's own numbers tells its caller: one camera hides depth.
const ONE_ANGLE = "one camera angle hides depth: a wheel above the floor can look on it, and parts out of line can look lined up. Before calling contact, clearance or alignment right, shoot it again from another side (the app's camera keys in actions, or a focus query in the path) or read the page's probe numbers."
// What a caller whose own model reads the frames is reminded of, for its own question.
const NATIVE_RELEVANCE = "First check that what you ask about is in view and framed well enough to judge: a shot without it answers nothing, so reframe it and take it again."
const SUBJECT_NOTES = {
  "not in view": "subject not in view: this shot cannot answer the question and is no evidence either way; reframe it (camera keys in actions, a focus query in the path, a region) and take it again.",
  partly: "subject partly visible: judge only what shows, and reframe for the rest.",
  unknown: "subject not established: the vision helper did not start with its Subject line, so its answer is no evidence whether what you asked about is in this shot or not; reframe it or ask again before relying on it.",
}

/**
 * The arguments both view tools take (workflow_app_view, workflow_review_view) besides where the
 * page is: what to ask, timing, frames, scripted input, and how to capture it for judging.
 */
export function viewArgs(z, { canvas = false } = {}) {
  return {
    question: z.string().max(1000).describe("What to check in the screenshot").optional(),
    wait_ms: z.number().int().min(0).max(15000).describe("Extra time after load for rendering, default 2500").optional(),
    width: z.number().int().min(320).max(2560).optional(), height: z.number().int().min(240).max(1600).optional(),
    frames: z.number().int().min(1).max(8).describe("Screenshots to take, default 1").optional(),
    interval_ms: z.number().int().min(50).max(5000).describe("Time between frames, default 500").optional(),
    actions: z.array(z.object({ type: z.enum(["press", "down", "up", "click", "tap", "type", "wait"]), key: z.string().optional(),
      ...(canvas ? {} : { selector: z.string().max(200).optional() }), x: z.number().int().min(0).max(4000).optional(), y: z.number().int().min(0).max(4000).optional(), text: z.string().max(200).optional(), ms: z.number().int().min(0).max(5000).optional() })).max(20).describe("Click or tap via CSS selector for one visible target OR integer x,y in viewport pixels. Tap enables mobile touch before loading. wait: ms. press/down/up: key. type: text.").optional(),
    hide: z.array(z.string().max(200)).max(20).describe("CSS selectors hidden in every frame, after the actions").optional(),
    overlays: z.enum(["both", "scene", "as-is"]).describe("both (default) adds a scene-only shot when overlays cover a canvas, scene takes only that, as-is skips it").optional(),
    lens: z.enum(["look", "physical", "both"]).describe("look, physical (contact, clearance, intersections, obstacles, scale) or both, the default on a canvas page").optional(),
    scale: z.number().min(1).max(3).describe("Device scale factor 1-3, default 1: 2 renders the page twice as sharp, for detail").optional(),
    region: z.object({ x: z.number().int(), y: z.number().int(), w: z.number().int(), h: z.number().int() })
      .describe("Capture only this part of the viewport (CSS pixels, as click uses), at scale").optional(),
    scenario: z.string().max(64).describe("A scenario from the project's motion spec: every observation tick is recorded and the frames go to its events instead of fixed intervals; bound to ticks with the app's own step, bracketed in real time.").optional(),
    expectations: z.array(z.string().max(48)).max(16).describe("Expectation ids from the motion spec to judge and show; default: the scenario's own.").optional(),
  }
}

/**
 * One look at a local page as the view tools take it (workflow_app_view in src/view-plugin.js,
 * workflow_review_view in src/team-review-view.js): the browser's frames (args: viewArgs) saved
 * under a new shot id, described by the registry's vision model unless the caller's own model reads
 * images (native) or none is configured (unseen then says so). Where overlays cover a canvas, the
 * view also looks at the scene alone (args.overlays, default both; src/app-view.js viewApp), with the
 * project's own overlays (.nurel/testing.json overlays) hidden too: both saves that picture after the
 * frames, scene takes every frame that way. The describer is asked shotQuestion: whether the agent's
 * question's subject is in view first (subject, from parseSubject), and on a canvas page (args.lens,
 * default both there) the scene's physical plausibility too. args.probe (a caller that names it, as
 * workflow_godot does, gives its own or none), else the project's probe (.nurel/testing.json probe),
 * adds the page's own report as probe. args.ready (workflow_godot's) waits for a page that starts
 * after its load event, and the result and record say how that went (src/app-view.js viewApp): a
 * page that never started is not described and its record is marked diagnostic. args.scenario or
 * args.expectations record a scenario of the project's motion spec (.nurel/testing.json motion, read
 * from `checkout`, the candidate's in review; design/motion-evidence.md) with src/motion-run.js
 * runMotion: the frames go to its events (6 by default), the record gains its trace field and the
 * raw-trace sidecar, the describer gets the frames' inputs and times with the spec's look questions,
 * and the result the verdicts. A spec problem names its fix in trace and the view is taken at fixed
 * times; an explicit interval_ms keeps the frames at fixed times while the trace is still judged.
 * A motion run keeps the caller's deadline (epoch ms) and context.abort.
 * Resolves { id, files, fields, result }: the view's fields for the shot's record (recordShot, which the caller
 * writes with its own) and what the tool returns. A described shot's positions are on GRID whichever model
 * gave them (describeShot), and both say which frame its model was measured in (positions).
 */
export async function shootApp({ workspace, registry, context, url, args, native = false, unseen = UNSEEN, checkout = workspace, candidate, pairTap = false, phone = false, verifyAssets = false, deadline = Infinity, checkpoint }) {
  // A testing.json that cannot be read costs only its overlays and probe; the note says so.
  const project = await readSettings(workspace).then((file) => ({ selectors: file?.overlays ?? [], probe: file?.probe ?? undefined }), (error) => ({ selectors: [], error: error.message }))
  const motion = args.scenario !== undefined || args.expectations !== undefined ? await planView(workspace, checkout, args) : undefined
  const frames = args.frames ?? (motion?.plan ? 6 : 1)
  const asked = args.overlays ?? "both"
  // A shot holds at most 8 pictures, as many as the vision helper reads at once.
  const overlays = asked === "both" && frames === 8 ? "as-is" : asked
  const options = { checkInstances: checkout !== workspace, waitMs: args.wait_ms, width: args.width, height: args.height, frames, intervalMs: args.interval_ms ?? 500, actions: args.actions ?? [], hide: args.hide ?? [], pairTap,
    scale: args.scale ?? 1, region: args.region, overlays, phone, sceneHide: project.selectors, probe: "probe" in args ? args.probe : project.probe, ready: args.ready }
  // NurelCode's own browser, installed once the user allows it in the runtime's prompt when no browser here starts.
  const ran = motion?.plan && await withBrowser(context, async (browser) => (await import("./motion-run.js")).runMotion({ url, plan: motion.plan, web: motion.web, browser,
    numbersOnly: false, view: options, fixed: args.interval_ms !== undefined, deadline, ...(context.abort ? { signal: context.abort } : {}), ...(candidate ? { candidate } : {}) }))
  const view = ran ? ran.view : await withBrowser(context, (browser) => checkpoint
    ? checkpoint.capture(url, browser, args.ready, deadline)
    : viewApp(url, { browser, ...options }))
  const traced = ran && ran.mode !== "none" ? await pickShots(motion.plan, ran, args.interval_ms !== undefined) : undefined
  const pictures = traced ? traced.map((shot) => shot.png) : view.frames
  const saved = await saveFrames(workspace, view.scene ? [...pictures, view.scene] : pictures)
  const files = saved.files
  const relative = files.map((file) => path.relative(workspace, file))
  const record = traced ? await motionRecord({ workspace, id: saved.id, motion, ran, shots: traced, files }) : undefined
  // The timed frames, and the pictures of the scene alone: the extra last one (both) or every frame (scene).
  const timed = relative.slice(0, pictures.length)
  const scene = view.scene ? relative.slice(-1) : view.overlays?.taken === "scene" ? relative : []
  const changes = traced ? pictures.slice(1).map((png, index) => !png.equals(pictures[index])) : view.changes
  const times = record ? record.times : view.at
  const moved = changes.filter(Boolean).length
  const taken = `taken at ${times.join(", ")} ms`
  const motionLine = timed.length > 1 ? (moved ? `The screen changed between ${moved} of ${changes.length} consecutive frame pairs (${taken}).`
    : `All ${timed.length} frames are identical (${taken}): no visual change was detected in these captures.`) : undefined
  // What the picture is a part of, so the vision model judges sizes and detail at the right scale.
  const part = view.region ? ` It shows only the ${view.region.w}×${view.region.h} px region at (${view.region.x}, ${view.region.y}) of the ${view.width}×${view.height} page${view.scale ? `, at ${view.scale}× scale` : ""}.`
    : view.scale ? ` It is captured at ${view.scale}× scale for detail.` : ""
  const lens = args.lens ?? (view.sceneCanvas ? "both" : "look")
  const sequence = record ? record.context : timed.length > 1 ? ` These are ${timed.length} frames in order, ${taken}${args.actions?.length ? ", after the scripted input" : ""}; say what moves or changes between them.` : ""
  const delivery = view.failedRequests.some((line) => line.includes("expected an asset but received HTML"))
  const missing = (delivery || view.sceneCanvas && checkout !== workspace) ? await missingHeroNote(workspace, checkout) : ""
  const gap = [missing, delivery && "An asset URL returned HTML. Verify delivery in this build before judging the affected visuals. A placeholder cannot prove the asset loaded."].filter(Boolean).join(" ")
  const question = shotQuestion({ question: args.question, lens, context: `${gap ? ` ${gap}` : ""}${part}${sequence}${scene.length ? SCENE_QUESTION[view.overlays.taken] : ""}` })
  const reminder = shotQuestion({ question: args.question, lens, native: true })
  // A page that never started (args.ready) shows its loader: nobody is asked to describe it, and its
  // record says the frames are diagnostic, so no later reader judges the app from them.
  const graphics = view.consoleErrors.find((line) => line.startsWith("WebGL error: "))
  const fault = verifyAssets && view.visualFailure ? `${view.visualFailure}. Verify delivery and recapture before judging visual quality.`
    : view.phoneLayout > 480 ? `Phone layout is ${view.phoneLayout}px wide. Check the viewport meta tag.` : undefined
  const stopped = view.ready?.failed ? `The page could not start (${view.ready.failed})` : view.ready?.timedOut ? `The page did not start within ${Math.round(view.ready.ms / 1000)} s` : graphics ?? fault
  // One describer call per shot, after any motion run: the collector makes none (design/motion-evidence.md §3).
  // A paired tap is captured for one ordered candidate check. Describing it
  // separately would spend a second vision call for the same evidence.
  const described = stopped || native || view.tap ? undefined : await describeShot({ workspace, registry, files, question, view, unseen, signal: context.abort, deadline })
  const answer = graphics ? `${graphics}. These frames are diagnostic only. ${graphics.includes("associated program") ? "Bind the correct shader program before setting its uniforms in each render pass." : "Check the failing graphics call."} Repair and recapture before judging visual quality.`
    : fault ? `${fault} These frames are diagnostic only.`
    : stopped ? `${stopped}: these frames show it before it ran, so they are diagnostic only and the app is unassessed; they were not described.`
    : view.tap ? `Before and after a browser touch at (${view.tap.x}, ${view.tap.y}) in a ${view.tap.layout}px layout. Check this shot ID with workflow_image_check for View(touch) or View(change).`
    : described ? described.description
    : view.scene ? `Your model reads images: read ${timed.join(", ")} (${AS_SEEN}) and ${scene[0]} (${SCENE_ONLY}).${reminder ? ` ${reminder}` : ""}`
    : `Your model reads images: read ${relative.join(", ")}${scene.length ? ` (${SCENE_ONLY})` : ""} to see ${files.length > 1 ? "the frames" : "the screenshot"}.${reminder ? ` ${reminder}` : ""}`
  const review = stopped ? { status: "diagnostic" } : described?.visualReview
  const description = gap ? `${answer}\n${gap}` : answer
  // Only a describer answering the agent's own question states whether its subject shows; one that
  // skipped or garbled its Subject line leaves it unknown, so its plain "no" never reads as a finding.
  const subject = !native && !stopped && !view.tap && args.question ? parseSubject(answer) ?? "unknown" : undefined
  const reported = { consoleErrors: view.consoleErrors, consoleWarnings: view.consoleWarnings, pageErrors: view.pageErrors, failedRequests: view.failedRequests,
    ...view.automation ? { automation: true } : {},
    ...view.phoneLayout ? { phoneLayout: view.phoneLayout } : {},
    ...view.visualFailure ? { visualFailure: view.visualFailure } : {},
    ...view.externalOrigins?.length ? { externalOrigins: view.externalOrigins } : {} }
  const capture = { ...view.scale ? { scale: view.scale } : {}, ...view.region ? { region: view.region } : {}, ...view.hidden ? { hidden: view.hidden } : {}, ...view.tap ? { tap: view.tap } : {} }
  const note = overlayNote(view.overlays, { asked, timed: timed.length, project })
  const summary = motion && (record ? motionSummary(record) : { overall: "unknown", note: motion.note ?? ran?.gap ?? "no trace was recorded" })
  return { id: saved.id, files,
    fields: { url: view.url, requested: url, title: view.title, viewport: { width: view.width, height: view.height }, ...capture, question: args.question ?? null,
      ...lens !== "look" ? { lens } : {}, ...subject ? { subject } : {}, description, ...review ? { visualReview: review } : {}, ...described?.positions ? { positions: described.positions } : {}, ...view.probe ? { probe: view.probe } : {},
      ...view.ready ? { ready: view.ready } : {}, ...stopped ? { diagnostic: true, warning: stopped } : {},
      ...reported, motion: motionLine ?? null, changes, intervalMs: view.intervalMs, times, actions: checkpoint?.actions ?? args.actions ?? [],
      ...checkpoint ? { checkpoint: checkpoint.info } : {},
      ...asked !== "as-is" ? { overlays: { ...view.overlays ?? { asked, taken: "as-is" }, ...note ? { note } : {} } } : {}, ...scene.length ? { scene: scene.map((file) => path.basename(file)) } : {},
      ...record?.trace ? { trace: record.trace } : {}, ...record && Object.keys(record.notes).length ? { traceRun: record.notes } : {},
      ...summary && !record?.trace ? { traceNote: summary.line ?? summary.note } : {} },
    result: { url: view.url, ...(view.url !== url ? { requested: url } : {}), title: view.title,
      screenshot: relative[0], ...view.ready ? { ready: view.ready } : {}, ...(timed.length > 1 ? { frames: timed, motion: motionLine } : {}), ...view.scene ? { scene: scene[0] } : {}, ...note ? { overlays: note } : {}, ...capture,
      ...SUBJECT_NOTES[subject] ? { subject: SUBJECT_NOTES[subject] } : {}, description, ...review ? { visualReview: review } : {}, ...described?.positions ? { positions: described.positions } : {}, ...view.probe ? { probe: view.probe } : {},
      ...lens !== "look" && !(view.probe && "value" in view.probe) && !stopped ? { angles: ONE_ANGLE } : {}, ...summary ? { trace: summary } : {}, ...reported } }
}

// Parallel UI work can predate the asset plan itself. Compare the current plan to
// the checkout actually served, without importing files or changing the candidate.
async function missingHeroNote(workspace, checkout) {
  const { readAssetManifest } = await import("./assets.js")
  const plan = await readAssetManifest(workspace).catch(() => undefined)
  if (plan?.status !== "ok") return ""
  const heroes = plan.manifest.assets.filter((asset) => asset.role === "hero").slice(0, 12)
  const missing = (await Promise.all(heroes.map(async (asset) => {
    const file = await lstat(path.join(checkout, asset.file)).catch((error) => error.code === "ENOENT" ? null : undefined)
    return file === null && asset.id
  }))).filter(Boolean)
  return missing.length ? `Missing planned hero assets in this checkout: ${missing.join(", ")}. Review the UI here. The scene may show placeholders. Verify the actual assets in the integrated build before accepting visual quality.` : ""
}

// The motion spec `checkout` names (its own .nurel/testing.json motion, a candidate's in review;
// src/test-tiers.js motionPointer and readMotionSpec) planned for this view's scenario and
// expectations, before the browser starts: { plan, spec, web }, or { note } naming what to fix while
// the view is taken at fixed times.
async function planView(workspace, checkout, args) {
  const fixed = "so this view is at fixed times and judged nothing"
  const named = await motionPointer(workspace, { checkout })
  if (named.error) return { note: `${SETTINGS_FILE} cannot be read, ${fixed}: ${named.error}` }
  if (!named.pointer) return { note: `This project names no motion spec, ${fixed}: write one (version 1: signals, scenarios and expectations written from the task's criteria) and set the project setting testing.motion to its repo path.` }
  const read = await readMotionSpec(named.pointer, { checkout })
  if (read.status !== "ok") return { note: `The motion spec cannot be used, ${fixed}: ${specProblem(read, checkout)}` }
  const { planMotion } = await import("./motion.js")
  const frames = args.frames ?? 6
  const planned = planMotion(read.spec, { ...args.scenario === undefined ? {} : { scenario: args.scenario }, ...args.expectations === undefined ? {} : { expectations: args.expectations },
    frames, sceneOnly: (args.overlays ?? "both") === "both" && frames < 8 })
  if (!planned.ok) return { note: `The motion scenario cannot be planned, ${fixed}: ${planned.errors.join("; ")}` }
  return { plan: planned.plan, spec: { file: read.file, sha256: read.sha256 }, web: read.spec.web }
}

// Why the motion spec cannot be used, with its fix, as main or a reviewer reads it.
function specProblem(read, checkout) {
  const named = `${SETTINGS_FILE} motion names ${read.file}`
  if (read.status === "absent") return `${named}, which is not in ${checkout}: write the motion spec there (version 1 with signals and scenarios), or point motion at the spec with the project setting testing.motion`
  if (read.status === "outside") return `${named}, which leads outside the project; keep the spec inside it`
  if (read.status === "not-a-file") return `${named}, which is not a file`
  if (read.status === "too-large") return `${named}, which is ${read.bytes} bytes, past the ${MOTION_SPEC_BYTES / 1024} KB a motion spec may have`
  if (read.status === "not-json") return `${read.file} is not valid JSON: ${read.detail}`
  return read.errors.slice(0, 20).map((error) => `${read.file}: ${error}`).join("; ")
}

// The captures a motion shot keeps, in tick order: the kernel's selection (src/motion.js selectFrames,
// as buildMotionRecord makes it), or every fixed-time frame. A run that captured nothing has no shot.
async function pickShots(plan, ran, fixed) {
  const first = ran.attempts[0]
  if (!first.shots.length) throw new Error(`The motion run captured no picture${ran.problems.length ? ` (${ran.problems.join("; ")})` : ""}; take the view without scenario, or fix what stopped it`)
  if (fixed) return first.shots
  const { judgeTrace, selectFrames } = await import("./motion.js")
  const chosen = selectFrames(plan, judgeTrace(plan, first.trace, { interference: first.interference }), first.shots, { refused: ran.budget.refused })
  const shots = chosen.frames.flatMap((frame) => first.shots.filter((shot) => shot.tick === frame.tick).slice(0, 1))
  return shots.length ? shots : first.shots.slice(-1)
}

// The record's trace field built by the kernel (src/motion.js buildMotionRecord) with each kept frame
// named, and its raw-trace sidecar saved beside the shot. Resolves { trace, notes, context, times }:
// notes keep what the collector saw besides (missed captures, the retry, problems); context is what
// the describer is told; a record the kernel refuses shows as malformed, never dropped.
async function motionRecord({ workspace, id, motion, ran, shots, files }) {
  const { buildMotionRecord } = await import("./motion.js")
  const names = new Map(shots.map((shot, index) => [shot, path.basename(files[index])]))
  const attempts = ran.attempts.map((attempt) => ({ ...attempt, shots: attempt.shots.map((shot) => ({ ...Object.fromEntries(Object.entries(shot).filter((entry) => entry[0] !== "png")),
    ...names.has(shot) ? { file: names.get(shot) } : {} })) }))
  const built = buildMotionRecord({ id, plan: motion.plan, spec: motion.spec, mode: ran.mode, attempts, budget: ran.budget, stability: ran.stability, replay: { status: "not-attempted" },
    ...ran.renderer ? { renderer: ran.renderer } : {}, cost: { wallMs: ran.wallMs } })
  const notes = { ...ran.missed.length ? { missed: ran.missed } : {}, ...ran.retry ? { retry: ran.retry } : {}, ...ran.problems.length ? { problems: ran.problems } : {} }
  if (built.ok) await saveSidecar(workspace, id, built.sidecar.text)
  const sequence = framesContext(motion.plan, ran.attempts[0].trace.samples, shots, built.ok ? built.trace : undefined)
  return { ...built.ok ? { trace: built.trace } : { malformed: `motion: unknown (malformed: ${built.reason})` }, notes, ...sequence,
    tickTimes: new Map(ran.attempts[0].trace.samples.map((sample) => [sample.tick, sample.t])) }
}

// What the describer is told about motion frames (§12): each frame's binding in time, and each
// requested expectation's look question bound to its frames. An owned frame is its tick's exact time
// (one whose capture check saw the page move says so); a real-time frame is its request time and the
// interval it was captured in, so it is never placed before an input that interval crosses. No
// numbers of the trace and no event names, so the pictures are judged on their own.
export function framesContext(plan, samples, shots, trace) {
  const times = new Map(samples.map((sample) => [sample.tick, sample.t]))
  const steps = traceInputs(trace)
  const s = (ms) => `${(ms / 1000).toFixed(2)} s`
  const at = shots.map((shot) => times.get(shot.tick) ?? 0)
  const lines = shots.map((shot, index) => {
    const frame = trace?.frames.find((item) => item.tick === shot.tick)
    const where = (from, to) => trace ? `, ${againstInputs(steps, from, to, s)}` : ""
    if (Array.isArray(shot.pageMs)) return `Frame ${index + 1}: asked for at ${s(shot.pageMs[0])}, captured between ${s(shot.pageMs[0])} and ${s(shot.pageMs[1])}${where(shot.pageMs[0], shot.pageMs[1])}`
    const exact = frame ? frame.binding === "exact" : shot.check?.matched === true
    return `Frame ${index + 1}: ${s(at[index])}${exact ? " exactly" : ""}${where(at[index], at[index])}${exact ? "" : ", though the page may have moved before the picture was taken"}`
  })
  const looks = plan.expectations.filter((expectation) => expectation.requested && expectation.look).flatMap((expectation) => {
    const shown = shots.flatMap((shot, index) => trace?.frames.some((frame) => frame.tick === shot.tick && frame.events.some((event) => event.id === expectation.id)) ? [index + 1] : [])
    return shown.length ? [`${shown.length > 1 ? "Frames" : "Frame"} ${shown.join(", ")}: ${expectation.look}`] : []
  })
  return { context: ` These are ${shots.length} frames of the motion scenario "${plan.scenario.name}" in order: ${lines.join("; ")}. Say what moves or changes between them.${looks.length ? ` ${looks.join(" ")}` : ""}`,
    times: at.map((t) => Math.round(t)) }
}

// The motion evidence as the tool returns it: the verdicts, the frames in order with their events
// (marked numeric) and binding, omissions with their follow-up calls, the claims and the budget.
export function motionSummary(record) {
  const notes = record.notes
  const extra = { ...notes.missed ? { missed: notes.missed.map((item) => `${item.keys.join(", ")} at ${item.atMs} ms: missed, ${item.reason} (latency ${item.latencyMs} ms, tolerance ${item.toleranceMs} ms)`) } : {},
    ...notes.retry ? { retry: notes.retry.attempted ? `${notes.retry.ids.join(", ")}: perturbed by suspected capture interference, judged again by attempt 2, numbers only${notes.retry.truncated ? ` (cut short: ${notes.retry.truncated})` : ""}`
      : `${notes.retry.ids.join(", ")}: unknown (perturbed): ${notes.retry.reason}; ${notes.retry.advice}` } : {},
    ...notes.problems ? { problems: notes.problems } : {} }
  if (!record.trace) return { overall: "unknown", line: record.malformed, ...extra }
  const trace = record.trace
  const claims = trace.claims
  const check = (name, value) => `${name} ${value.checked} checked, ${value.failed} failed${value.skipped ? `, ${value.skipped} skipped` : ""}`
  return { overall: trace.overall, level: trace.level, clock: claims.clock,
    verdicts: trace.verdicts.map((verdict) => `${verdict.id} (${verdict.kind}): ${verdict.result}${verdict.reason ? ` (${verdict.reason})` : ""}${verdict.observed ? ", violation observed under suspected interference" : ""}`
      + `${Number.isFinite(verdict.atMs) ? ` at ${Number(verdict.atMs.toFixed(1))} ms` : ""}; precision required ≤ ${Number(verdict.precision.requiredMaxGapMs.toFixed(3))} ms, achieved ${verdict.precision.achievedMaxGapMs === null ? "none" : `${Number(verdict.precision.achievedMaxGapMs.toFixed(3))} ms`}`
      + `${verdict.attempt > 1 ? `; attempt ${verdict.attempt}, numbers only` : ""}${verdict.criterion ? `; criterion ${verdict.criterion}` : ""}`),
    frames: trace.frames.map((frame) => `${frame.frame ?? `tick ${frame.tick}`}: ${frameTime(frame, record.tickTimes, traceInputs(trace))}`
      + `${frame.events.length ? `; numeric events: ${frame.events.map((event) => `${event.id ? `${event.id} ` : ""}${event.role}${event.ofPeak ? ` (${Math.round(event.ofPeak * 100)}% of the peak)` : ""}`).join(", ")}` : ""}`
      + `; ${frameBinding(frame)}`),
    ...trace.omitted.length ? { omitted: trace.omitted.map((item) => `${item.id ?? item.key} ${item.role}: ${item.reason}${item.note ? `, ${item.note}` : ""}; next: ${JSON.stringify(item.next)}`) } : {},
    claims: `clock ${claims.clock}; observed at the ${claims.observation.boundary}${claims.observation.stepMs ? ` every ${claims.observation.stepMs} ms` : ""} (gaps median ${claims.observation.gapMs.median} ms, max ${claims.observation.gapMs.max} ms); `
      + `${check("pause", claims.stability.pause)}, ${check("capture", claims.stability.capture)}, ${check("pixels", claims.stability.pixels)}${claims.stability.pixels.region ? ` (${claims.stability.pixels.region})` : ""}; `
      + `replay ${claims.replay.status}; renderer ${claims.renderer}${claims.assumptions.length ? `; assumes ${claims.assumptions.join(", ")}` : ""}`,
    budget: `${trace.budget.attempts.used} of ${trace.budget.attempts.limit} captures, ${Math.round(trace.budget.bytes.used / 1024)} KB of ${Math.round(trace.budget.bytes.limit / 1048576)} MB`
      + `${trace.budget.skippedChecks.length ? `; unchecked: ${trace.budget.skippedChecks.map((item) => `${item.key} (${item.reason})`).join(", ")}` : ""}`,
    ...extra }
}

/**
 * What the describer is asked about a shot: the agent's question after RELEVANCE, or the default
 * look at what rendered, then context (region, frames, scene-only picture), then the physical lens
 * unless lens is look; physical without a question asks only the physical check. native: what a
 * caller reading the frames itself is reminded of instead, "" when nothing.
 */
export function shotQuestion({ question, lens, context = "", native = false }) {
  const physical = lens === "look" ? "" : PHYSICAL
  if (native) return [question ? NATIVE_RELEVANCE : "", physical].filter(Boolean).join(" ")
  const asked = question ? `${RELEVANCE}\nQuestion: ${question}` : lens === "physical" ? "" : QUESTION
  // A narrow question still gets the problems nobody asked about; physical alone is that check only.
  const other = lens === "physical" ? "" : lens === "look" ? question ? OTHER.page : "" : OTHER.scene
  return [`${asked}${context}`.trim(), other, physical, GRID].filter(Boolean).join("\n")
}

// A description that places things says how to read its numbers (GRID), with the page's CSS pixels
// (what click takes) when the picture is the whole page, and what its describer's measured frame
// (positions, describeShot's) made of them: read onto the grid from the model's own, or unverified.
export function gridNote(description, view, positions) {
  if (!positionPairs(description).length) return description
  const page = view.region ? "" : `in the ${view.width}×${view.height} page, x × ${view.width / 1000} and y × ${view.height / 1000} give CSS pixels`
  if (positions?.frame === "unknown")
    return `${description}\n(Positions were asked for on a 0-1000 grid of the picture, but this vision model's position frame could not be verified${page ? `; if they are on that grid, ${page}` : ""}.)`
  const own = { grid: "0-1000", pixels: "pixels", unit: "0-1 fractions", scaled: "scaled coordinates" }[positions?.frame]
  const converted = positions?.converted ? `, converted from the model's own frame (${own}${positions.swapped ? ", y before x" : ""}), measured ${positions.measured}` : ""
  return `${description}\n(Positions are on a 0-1000 grid of the picture${converted}${page ? `; ${page}` : ""}.)`
}

/** The subject line a describer starts with (RELEVANCE): "visible", "partly" or "not in view", else undefined. */
export function parseSubject(description) {
  const line = String(description ?? "").split("\n").find((text) => text.trim()) ?? ""
  const found = /^\W*subject\W*(not in view|partly(?: visible)?|visible)\b/i.exec(line)?.[1].toLowerCase()
  return found && (found.startsWith("not") ? "not in view" : found.startsWith("partly") ? "partly" : "visible")
}

// What looking at the scene alone gave, in a line for the caller: which picture is which, or why
// there is no scene-only one. Nothing for a page without a canvas the project's overlays never match.
function overlayNote(overlays, { asked, timed, project }) {
  if (asked === "as-is") return undefined
  const unread = project.error ? ` The project's overlays were not hidden: ${project.error}` : ""
  const invalid = (overlays?.hidden ?? []).filter((item) => item.invalid).map((item) => item.selector)
  const problems = `${invalid.length ? ` Not CSS, so not hidden: ${invalid.join(", ")}.` : ""}${unread}`
  const what = [...overlays?.covering ? [`${overlays.covering} element${overlays.covering === 1 ? "" : "s"} over the ${overlays.canvas.width}×${overlays.canvas.height} canvas`] : [],
    ...(overlays?.hidden ?? []).filter((item) => item.matched).map((item) => item.selector)].join(", ")
  if (!overlays) return `8 frames leave no room for a scene-only shot; take one with overlays scene.${problems}`
  if (overlays.taken === "both") return `screenshot${timed > 1 ? " and frames" : ""}: ${AS_SEEN}; scene: ${SCENE_ONLY} (hid ${what}).${problems}`
  if (overlays.taken === "scene") return `${SCENE_ONLY} (hid ${what}).${problems}`
  if (overlays.error) return `The overlays could not be hidden (${overlays.error}), so the screenshot is as the user sees it.${problems}`
  if (overlays.same) return `Hiding the overlays changed nothing in the picture: the screenshot shows the scene as the user sees it.${problems}`
  if (overlays.canvas) return `Nothing covers the canvas: the screenshot shows the scene as the user sees it.${problems}`
  if (asked === "scene" || project.selectors.length) return `No canvas fills the page and no project overlay matched, so nothing was hidden.${problems}`
  return problems.trim() || undefined
}

/**
 * What reads images for NurelCode (the vision plugin's backing, src/vision.js visionBacking) says
 * about saved frames (up to 8 image files in the workspace), asked `question`: the vision helper the
 * user added, else main's own model when it reads images. `unseen` when neither, and the reason when
 * it could not answer. A caller's signal and deadline stop the request, including its response body,
 * and reject with the stop reason. The app view, a reviewer's view, Blender's renders
 * (src/plugins/blender/run.js) and generated media (src/plugins/media.js) are described this way.
 */
export async function describeFrames({ workspace, registry, files, question, unseen = UNSEEN, signal, deadline = Infinity, brief = false, dedicated = false }) {
  signal?.throwIfAborted()
  if (deadline <= Date.now()) throw new DOMException("The operation was aborted due to timeout", "TimeoutError")
  const describe = async (signal) => {
    signal?.throwIfAborted()
    const reader = await visionReader({ registry, workspace, dedicated })
    signal?.throwIfAborted()
    if (!reader || dedicated && lanes.get(reader.model)?.running >= reader.streams) return unseen
    return reader.ask(question, files, undefined, signal, { brief }).catch((error) => {
      signal?.throwIfAborted()
      return dedicated ? unseen : undescribed(error)
    })
  }
  return Number.isFinite(deadline) ? withTimeout(deadline - Date.now(), describe, signal) : describe(signal)
}

const undescribed = (error) => `The vision model could not describe it: ${error.message}`

/**
 * describeFrames for a shot (shootApp), whose describer is asked for positions on GRID: the frame its
 * model really answers in is measured first, at most monthly (daily while unverified), in one request bounded by
 * FRAME_MS (src/vision-frame.js measureFrame, its cache XDG_STATE_HOME/nurelcode/vision-frames.json),
 * and the positions in its answer are read onto GRID (toGrid) before gridNote says how to read them.
 * Resolves { description, positions: { frame, swapped?, converted, measured } }, positions only when
 * a model was asked.
 */
export async function describeShot(options) {
  options.signal?.throwIfAborted()
  const deadline = options.deadline ?? Infinity
  if (deadline <= Date.now()) throw new DOMException("The operation was aborted due to timeout", "TimeoutError")
  const describe = (signal) => readShot({ ...options, signal })
    .catch((error) => { signal?.throwIfAborted(); throw error })
  return Number.isFinite(deadline) ? withTimeout(deadline - Date.now(), describe, options.signal) : describe(options.signal)
}

async function readShot({ workspace, registry, files, question, view, unseen = UNSEEN, env = process.env, transport = fetch, signal, deadline = Infinity }) {
  const running = () => {
    signal?.throwIfAborted()
    if (deadline <= Date.now()) throw new DOMException("The operation was aborted due to timeout", "TimeoutError")
  }
  running()
  const reader = await visionReader({ registry, workspace, env })
  running()
  if (!reader) return { description: unseen, visualReview: { status: "unavailable" } }
  const header = await readFile(files[0], { signal })
  const size = { width: header.readUInt32BE(16), height: header.readUInt32BE(20) }
  running()
  // A model without an upstream id is not measured: its own ask fails and says why.
  const entry = reader.identity && await measureFrame({ identity: reader.identity, size, workspace, file: framesFile(env), signal,
    ask: (prompt, picture, signal) => reader.ask(prompt, [picture], timedFetch(transport, FRAME_MS), signal) })
  running()
  const visualReview = { model: reader.model, ...(reader.serving ? { serving: reader.serving } : {}), status: "described" }
  const answer = await reader.ask(question, files, transport, signal).catch((error) => {
    visualReview.status = "unavailable"
    signal?.throwIfAborted()
    return undescribed(error)
  })
  running()
  if (!answer?.trim()) return { description: unseen, visualReview: { ...visualReview, status: "unavailable" } }
  if (!entry) return { description: answer, visualReview }
  const read = toGrid(answer, entry, size)
  const positions = { frame: entry.frame, ...entry.swapped ? { swapped: true } : {}, converted: read.converted, measured: entry.checkedAt.slice(0, 10) }
  return { description: gridNote(read.text, view, positions), positions, visualReview }
}

/**
 * What reads images (visionBacking) as ask(prompt, files, transport, signal), resolving its answer, with its
 * model (provider/alias) and that model's identity (src/vision.js visionIdentity); undefined when
 * nothing does. Each ask is a request of its own, with no conversation: workflow_image_check
 * (src/image-tools.js) relies on that.
 */
export async function visionReader({ registry, workspace, env = process.env, dedicated = false }) {
  const loaded = await loadRegistry(registry, workspace)
  const backing = visionBacking(loaded)
  if (!backing) return undefined
  // A native writer can inspect its own output. Only offload an automatic first look to
  // the configured helper or the same account's dedicated vision role.
  if (dedicated && !backing.specialist) {
    if (!backing.gateway || !backing.model.startsWith(loaded.main?.split("/")[0] + "/")
      || resolveModel(loaded, backing.model, false).model.gateway?.role !== "vision") return undefined
  }
  if (backing.gateway) {
    const gateway = backing.model
    const { askModelAt } = await import("./endpoints.js")
    // Short, structured answers come back in seconds: a modest allowance (effort low leaves room to
    // think), and once more with more room when the model spent it all thinking. No more requests in
    // flight than the model serves at once (the gateway queues the rest), whoever asks.
    const [providerID, alias] = [gateway.slice(0, gateway.indexOf("/")), gateway.slice(gateway.indexOf("/") + 1)]
    const serving = loaded.providers[providerID].models[alias].gateway
    const streams = serving.streams ?? 2
    const once = (prompt, files, transport, signal, maxTokens) => inLane(gateway, streams, () => askModelAt(loaded, gateway, prompt, files, workspace, env, transport, signal, { effort: "low", maxTokens }))
    // brief: a short, structured answer (one frame's facing, a follow-up). Anything else (a review
    // over many pictures) thinks well past that allowance before it answers: it gets room at once.
    return { model: gateway, streams, serving: serving.serves, identity: JSON.stringify([gateway, serving.serves, visionIdentity(loaded.providers[providerID], loaded.providers[providerID].models[alias])]), ask: visionQuestion(once) }
  }
  const selected = resolveModel(loaded, backing.model, false)
  // The weights answering too: a tag or a gateway role can move to another model under one name.
  const api = visionIdentity(selected.provider, selected.model)
  const weights = [selected.model.served?.identity, selected.model.gateway?.serves].filter(Boolean)
  // As a gateway's model is asked above: effort low, an allowance, and, on a gateway, no more in flight
  // than it serves at once. A user's own effort for the helper (or main) still wins (src/endpoints.js).
  const streams = selected.provider.kind === "nurel" ? selected.model.gateway?.streams ?? 2 : Infinity
  const once = (prompt, files, transport, signal, maxTokens) => inLane(backing.model, streams, () => backing.specialist
    ? callSpecialist(loaded, backing.specialist, { prompt, image_paths: files }, workspace, env, transport, signal, { effort: "low", maxTokens }).then((result) => result.content[0].text)
    : askMain(loaded, prompt, files, workspace, env, transport, signal, { effort: "low", maxTokens }))
  return { model: backing.model, streams, identity: api && (weights.length ? `${api} ${JSON.stringify(weights)}` : api),
    ask: visionQuestion(once) }
}

// All routes report an empty answer by throwing. Only repeat a brief
// request that actually used the short allowance, once in the same lane.
function visionQuestion(once) {
  return (prompt, files, transport, signal, { brief = false } = {}) => {
    const ask = (tokens) => once(prompt, files, transport, signal, tokens)
    if (!brief) return ask(VISION_ROOM)
    return ask(VISION_TOKENS).catch((error) => {
      if (signal?.aborted || error.emptyAnswerBudget !== VISION_TOKENS) throw error
      return ask(VISION_ROOM)
    })
  }
}

// What a gateway vision model may spend on a brief answer: a short structured one takes a few hundred
// tokens and a few seconds, with room left for effort low's thinking. A review over many pictures
// thinks for several thousand tokens before it answers (measured: 1500 spent, nothing said, 40 s);
// it gets VISION_ROOM, as does a brief one that thought its allowance away.
export const VISION_TOKENS = 1500
export const VISION_ROOM = 8000

// Requests in flight and waiting, per gateway model (provider/alias), across everything in this process.
const lanes = new Map()

/** Runs run() once fewer than limit requests to reference are in flight; resolves what it does. */
export async function inLane(reference, limit, run) {
  const lane = lanes.get(reference) ?? { running: 0, waiting: [] }
  lanes.set(reference, lane)
  // A finished request hands its place straight to the next waiting one, so none can slip in between.
  if (lane.running >= Math.max(1, limit)) await new Promise((resolve) => lane.waiting.push(resolve))
  else lane.running += 1
  try {
    return await run()
  } finally {
    const next = lane.waiting.shift()
    if (next) next()
    else if (--lane.running === 0) lanes.delete(reference)
  }
}

/**
 * The model that supervises continuity from what a vision model saw (src/continuity.js): a gateway's
 * @reviewer role while it can answer, else main's model. Asked with effort low and room to answer
 * (a thinking model can spend a small allowance thinking and answer nothing), once more when it does.
 * { model, ask(prompt) }, or undefined without a main model.
 */
export async function continuitySupervisor({ registry, workspace, env = process.env, transport = fetch }) {
  const loaded = await loadRegistry(registry, workspace)
  const reviewer = gatewayRole(loaded, "reviewer")
  const reference = reviewer ?? loaded.main
  if (!reference) return undefined
  const { askModelAt } = await import("./endpoints.js")
  const streams = resolveModel(loaded, reference, false).model.gateway?.streams ?? 2
  const ask = (prompt) => inLane(reference, streams, () => askModelAt(loaded, reference, prompt, [], workspace, env, transport, undefined, { effort: "low", maxTokens: 24000 }))
  // Asked once more only when it answered nothing or the connection failed: a refusal (402 for want of
  // credit, a quota, any 4xx) or a server error would only be billed or refused again.
  return { model: reference, ask: (prompt) => ask(prompt).then((text) => typeof text === "string" && !text.trim() ? ask(prompt) : text,
    (error) => error.status === undefined || /answered nothing|returned no text/.test(error.message) ? ask(prompt) : Promise.reject(error)) }
}

/**
 * Whether the model behind this very tool call reads images itself: chat agents and /models can
 * differ from main. Only what this launch configured as image-capable (visionModels, provider/alias)
 * counts; an unknown caller uses the vision helper.
 */
export async function callerSeesImages(input, context, visionModels) {
  if (!visionModels.length || !context.sessionID || !context.messageID) return false
  const message = await input.client?.session.message({ path: { id: context.sessionID, messageID: context.messageID }, query: { directory: input.directory } })
    .then((response) => response.data?.info, () => undefined)
  return Boolean(message?.providerID && visionModels.includes(`${message.providerID}/${message.modelID}`))
}
