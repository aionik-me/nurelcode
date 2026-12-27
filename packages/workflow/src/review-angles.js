import { createHash } from "node:crypto"
import { assetIndex } from "./asset-index.js"
import { loadGoal } from "./goal.js"
import { FINISH } from "./finish.js"
import { loadRegistry } from "./registry.js"
import { transcript } from "./engine/index.js"
import { readTier } from "./team-test-tiers.js"
import { angleSettings } from "./team-config.js"
import { hasActiveOwnerGoal } from "./team-request-cap.js"
import { withTimeout } from "./timeout-signal.js"
import { taskPaths } from "./team-worktree.js"
import { briefItems } from "./team-submission.js"

// Review angles: short checklists that ask the team to look at work from several sides before it
// counts as complete, 3D, Blender and Godot work above all. They come at natural checkpoints only, never on
// a timer or every turn: in the review input (once per task, every
// review under strict), in a visual task's commit result just before it submits (once per task), and to
// main when visual work merges or is integrated, when it records a visual goal criterion as passing, and
// as a step back every few merged tasks, at most once per cooldown (settings: team-config.js
// angleSettings). A note is a tool result or a synthetic part of a message NurelCode sent, never a
// user message, so it is no go-ahead for /pause; it is stored with what it rides on, so later
// requests replay the same bytes and the cached prefix holds. What was said lives in the team store
// (review-angles/), so a restart neither forgets nor repeats it. A library, not a plugin.
// The finish level a task froze when admitted (its goal link, src/goal-focus.js goalLink; the review row
// of src/finish.js) picks its angle mode (ship off, polish strict, solid the project's) and adds what
// blocks to its review note, so the levels never fork the reviewer's prompt and a later level change
// never moves a running task's review contract. Work outside a goal keeps the project's mode.

// How a reviewer answers each angle or criterion, one line each (strict angles, src/asset-history.js).
export const ANSWER = "pass, fail or needs evidence, with what it rests on (screens: <id> of a render or screenshot, an IMG id, a test, or file:line)"

// One line per angle; the in-engine line names what each role looks with. Detail and in-engine
// each name the evidence that can show them: a wide app shot cannot show texture or small parts.
// Work on frozen 3D assets (snapshot.assets, src/assets.js) is judged at its intended view instead:
// economy there, its frozen target and ceiling, and where each model came from; never for detail
// past the frozen phase. Other 3D work keeps the angles it had.
const ANGLES = {
  "3d": (role, assets) => [
    "Silhouette: reads right from the front, side, top and three-quarter views",
    "Scale: matches a reference or real-world dimensions, and fills the frame it is shown in",
    "Parts: everything the spec or its reference images (workflow_image_find) show is there",
    assets ? "Readability and economy at the intended view: judged from the distance render, the model reads as its role there, and detail too small to see from that distance (small parts, bevels, text as geometry, extra texture maps) is waste, not quality; never ask for detail past the frozen phase"
      : "Detail: fitted joints, bevels, baked textures, normal maps and material variation appropriate to the brief and viewing distance, judged from close Blender renders of the exported model (material close-up, wireframe)",
    `In-engine: placement, scale against the scene, lighting and motion in ${{ main: "a workflow_app_view scene-only shot of the running app", reviewer: "a workflow_review_view scene-only shot of the candidate", coder: "the app (loader, scale, orientation, spin axes)" }[role]}, with the HUD hidden and the subject framed`,
    assets ? `Budget: triangles, primitives and decoded texture against each asset's frozen target, under the ceiling the merge gate fails (${{ main: "the task's gate record", reviewer: "the [3D assets] table in your review input", coder: "nb.report()" }[role]})`
      : "Budget: triangles and texture sizes (the render stats) within the web budget",
    ...assets ? ["Base: where each model came from (found, adapted or built) and how it was adapted, from its .asset.json record; a build says why nothing found fit"] : [],
    "Placement: fits the scene's style, placement rules and collisions where it sits",
    "Physics and relevance: the subject is in view; contact, clearance, intersections, obstacles in paths, scale",
  ],
  game: (role) => [
    "Runs: the web build starts and plays without console errors (workflow_godot export)",
    "Controls: each input the spec names (InputMap actions) does what it says, shown with scripted actions and frames",
    "Scene: nodes, scripts and signals wired as the spec says, nothing missing (workflow_godot scene and check)",
    "Physics: every body has a collision shape; nothing falls through, sinks, floats, overlaps or blocks a path (workflow_godot audit)",
    `Look and scale: placement, scale, readability and style in ${{ main: "a workflow_godot export shot", reviewer: "the task's export shots in your review input", coder: "a workflow_godot export shot" }[role]}, the subject framed`,
    "Rules: GDScript tests prove the game's rules and edge cases (workflow_godot test)",
    "Godot 4: typed GDScript without Godot 3 idioms, and check passes",
  ],
  "web-game": (role) => [
    `Gameplay: follow a real input through to its visible consequence in ${{ main: "the merged game with nurelcode testing play", reviewer: "workflow_review_view on this candidate", coder: "a playable preview of this commit" }[role]}. Inspect the action and recovery, beyond the title screen.`,
    "Art direction: judge the requested look at player distance. Check silhouettes against the environment, depth, contact, lighting, material contrast and a distinctive detail in motion. Keep stylization intentional.",
    "Readability: test the busiest encounter at target screen sizes. Check the full player silhouette at movement extremes, text over the brightest scenery, touch hints and feedback in motion. Inspect failure and restart where relevant.",
    "Motion: compare successive frames with state or travel measurements. Check control direction, occlusion and frame pacing on the intended device.",
  ],
  ui: (role) => [
    "Direction: compare the focal point, hierarchy and distinctive details with the brief or approved reference. Preserve unaffected states.",
    `Layout: inspect phone and desktop widths via ${{ main: "workflow_app_view on the merged app", reviewer: "workflow_review_view on the exact candidate", coder: "workflow_task_test preview on the commit" }[role]} when available. Check clipping, contrast, spacing and reachability with real content.`,
    "Interaction: exercise the main action and verify its visible result, focus and recovery where relevant. Test persistence with isolated data. Never ship test controls that overwrite user data.",
    "Evidence: cite the states compared, reuse matching captures and report any unverified flow. Distinguish regressions from optional polish.",
  ],
  code: () => [
    "Acceptance: every requirement and criterion is met",
    "Edge cases: empty, invalid, large and repeated input",
    "Contracts: trace changed inputs, outputs and errors to a real caller",
    "State: retries, cancellation, ordering and cleanup leave consistent state",
    "Permissions: preserve the intended access and data boundaries",
    "Tests: a regression test distinguishes broken and correct behaviour",
    "UX: what a user actually sees and does",
    "Performance: no needless work on hot paths",
  ],
}

const MODEL_FILE = /\.(?:glb|gltf|blend|fbx|obj)$/i
const MENTION = /\bblender\b|\bworkflow_blender\b|\.(?:glb|gltf|blend)\b/i
// A goal criterion about how something looks, and one about 3D work in particular.
const VISUAL = /\b(?:visual|visible|looks?|appearance|render(?:s|ed)?|scene|models?|mesh|assets?|textures?|materials?|lighting|camera|frame|silhouette|3d|blender|glb|gltf|sprites?|animations?|ui|screens?|layout|style)\b/i
const SOLID = /\b(?:3d|models?|mesh|assets?|blender|glb|gltf|scene|textures?|materials?|silhouette|renders?)\b/i
const UI_FILE = /\.(?:html?|css|scss|sass|less|[jt]sx|vue|svelte|astro)$/i
const UI_GOAL = /\b(?:ui|ux|website|web page|web app|responsive layout|mobile layout|user interface|landing page)\b/i
const GAME_FILE = /\.(?:gd|tscn|tres|godot)$/i
const GAME = /\bgodot\b|\bworkflow_godot\b|\bgdscript\b|\.(?:gd|tscn|tres)\b/i
const WEB_GAME = /\b(?:(?:web|browser|canvas|webgl|html5)[ -](?:based[ -])?game|gameplay|playable (?:game|loop)|phaser|(?:first|third)[- ]person(?: [\w-]+){0,2} shooter|view\(play\))(?=\W|$)/i
const webSource = (file) => !/(?:^|\/)(?:tests?|__tests__|fixtures?)\/|\.(?:spec|test)\./i.test(file)

/**
 * "3d" for work on 3D assets: model files or Blender .py scripts in its paths, Blender or model files
 * in its words, or render records. Else "game" for Godot work: GDScript, scene or project files in
 * its paths, Godot in its words, or Godot export shots. Else "web-game" for browser gameplay,
 * "ui" for web view files, otherwise "code". rendered is what the task's
 * shots say ("3d" or "game", from renderedTasks).
 */
export function angleDomain({ paths = [], text = "", rendered }) {
  if (rendered === "3d" || MENTION.test(text) || paths.some((file) => MODEL_FILE.test(file) || /\.py$/i.test(file) && /blender|bpy/i.test(file))) return "3d"
  if (rendered === "game" || GAME.test(text) || paths.some((file) => GAME_FILE.test(file))) return "game"
  const source = paths.filter(webSource)
  if (source.some((file) => /\.(?:html?|[mc]?[jt]sx?|glsl|wgsl|vue|svelte)$/i.test(file)) &&
    (WEB_GAME.test(text) || source.some((file) => /(?:^|\/)(?:gameplay|game)\.[mc]?[jt]sx?$/i.test(file)))) return "web-game"
  return source.some((file) => UI_FILE.test(file)) ? "ui" : "code"
}

// Only fixed descriptions cross into the preview's vision question. A brief
// can contain private paths, instructions and work deferred to another branch.
const DETAILS = [
  [/\b(?:weapons?|rifles?|guns?|viewmodels?|swords?)\b/i, "weapon silhouette and connected parts"],
  [/\b(?:characters?|pilots?|riders?|figures?|people|faces?)\b/i, "character proportions and pose"],
  [/\b(?:drones?|enemies|enemy|opponents?)\b/i, "unit silhouettes"],
  [/\b(?:vehicles?|cars?|ships?|aircraft)\b/i, "vehicle form and scale"],
  [/\b(?:buildings?|architecture|cover|city|cities)\b/i, "environment depth and surfaces"],
  [/\b(?:ocean|water|sea|whitecaps?)\b/i, "water surface"],
  [/\b(?:weather|storm|rain|snow|lighting|lightning)\b/i, "weather or lighting"],
  [/\b(?:hud|instruments?|gauges?)\b/i, "HUD contrast"],
]

export function gameplayFocus(task, candidate) {
  // A running browser preview may be the first evidence of the platform
  // when Main delegated without file paths. Reviews know the actual diff.
  const paths = candidate?.files ?? task.snapshot?.permission?.taskPaths ?? ["index.html"]
  if (angleDomain({ paths, text: `${task.title}\n${task.prompt}` }) !== "web-game") return
  const items = briefItems(task.prompt).filter((text, index) =>
    (!candidate?.scope || candidate.scope.shipped.includes(`I${index + 1}`)) &&
    (/^View\(play\):/i.test(text) || !/^View\(/i.test(text) && /\b(?:visible|legibl[ey]|readable|drawn|detailed|renders?|rendered|silhouettes?|looks?|textured|stylized|realistic|dimensional)\b/i.test(text)))
  const cues = DETAILS.filter(([pattern]) => items.some((item) => pattern.test(item))).map(([, cue]) => cue)
  if (!cues.length) return
  return `In gameplay, inspect ${cues.join(", ")}. Give the screen location and a visible detail for each, or mark it unverified. Distinguish intentional stylization from rough stand-ins. Labels and transient effects cannot establish model detail.`
}

/** A task's domain from its paths, its candidate's (or a commit's) files, its title and prompt, and what its shots say. */
export function taskDomain(task, rendered, files = task.candidate?.files ?? []) {
  return angleDomain({ paths: [...taskPaths(task) ?? [], ...files], text: `${task.title}\n${task.prompt}`, rendered: rendered.get(task.id) })
}

/**
 * The tasks the Blender plugin rendered models for ("3d") or the Godot plugin exported a web build for
 * ("game"), by id, from the project's asset index (src/asset-index.js), never by listing the shots.
 */
export async function renderedTasks(store) {
  return (await assetIndex(store)).rendered
}

// One short prompt for normal code. Keep the diff-only path for small
// changes and reserve explicit per-angle answers for strict reviews.
async function codeFocus(store, task, files) {
  if (!files.length || files.every(file => /\.(?:mdx?|rst|adoc)$/i.test(file))) return
  const tier = await readTier(store, task)
  const levels = [tier?.tier, tier?.diff?.tier]
  if (levels.includes("T0") && !levels.some(level => level && level !== "T0")) return
  const wide = levels.includes("T3") || levels.includes("T2") || files.length > 1
  return [
    "Review angles for this change (code): trace a changed path on normal and boundary inputs. For each blocker give a concrete trigger, expected vs actual result and exact location. Check for an existing guard or test that disproves it.",
    wide && "Follow the changed contract to a caller. Where relevant check permissions, retries, cancellation, ordering and cleanup. Identify a test that would fail before the fix.",
    "If evidence is missing, say what to check. Do not invent a defect or a test result.",
  ].filter(Boolean).join(" ")
}

/**
 * The note a review input gets, snapshotted by admission id as every admission note is: on, for a
 * task's first review when it changed code or visuals; strict, for every review, asking for an answer per angle.
 */
export async function reviewerAngles(store, { reviewID, admissionID, settings }) {
  const notes = store.records("review-angles/notes")
  const name = `${digest(admissionID)}.json`
  const frozen = await notes.read(name)
  if (frozen) return frozen.text ?? undefined
  const review = await store.records("reviews").read(`${reviewID}.json`)
  const task = await store.task(review.taskID)
  const domain = taskDomain(task, await renderedTasks(store), review.candidate?.files ?? task.candidate?.files)
  const level = FINISH[task.snapshot.goal?.finish]
  const mode = level?.angles ?? settings.mode
  const code = mode === "on" && domain === "code" ? await codeFocus(store, task, review.candidate?.files ?? []) : null
  const records = store.records("review-angles")
  return store.withStoreLock(async () => {
    const raced = await notes.read(name)
    if (raced) return raced.text ?? undefined
    const record = await records.read(`${task.id}.json`) ?? { version: 1, taskID: task.id }
    const strict = mode === "strict"
    const key = domain === "code" ? "code" : "reviewer"
    const angles = strict || mode === "on" && domain !== "code" && !record[key]
      ? `Review angles for this change${{ "3d": " (3D work)", game: " (game work)", "web-game": " (browser game)", ui: " (UI work)" }[domain] ?? ""}: ${strict
        ? `answer each angle explicitly in your findings, one line per angle: ${ANSWER}.`
        : `judge it from each before your verdict, from the ${domain === "game" ? "export shots, audit and tests" : ["ui", "web-game"].includes(domain) ? "candidate views and interaction tests" : "renders, stats and screenshots"}; a finding names the angle it fails.`}\n${list(domain, "reviewer", Boolean(task.snapshot.assets))}`
      : !record[key] ? code : null
    const text = [level?.review, angles].filter(Boolean).join("\n") || null
    await notes.write(name, { version: 1, admissionID, text })
    if (angles && !record[key]) await records.write(`${task.id}.json`, { ...record, [key]: { key: reviewID, at: Date.now() } })
    return text ?? undefined
  })
}

/**
 * The note a visual task's coder gets with a commit, its last step before it submits: once per task, the
 * same text again for the same tool call (key). It never blocks the commit or the submission.
 */
export async function coderAngles(store, { taskID, files, key, settings }) {
  const records = store.records("review-angles")
  const given = (await records.read(`${taskID}.json`))?.coder
  if (given) return given.key === key ? given.text : undefined
  const task = await store.task(taskID)
  if ((FINISH[task.snapshot.goal?.finish]?.angles ?? settings.mode) === "off") return
  const domain = taskDomain(task, await renderedTasks(store), files)
  if (domain === "code") return
  const text = `[Review angles] Before submitting, check these angles, each against ${domain === "game" ? "an export shot, the audit or the tests" : ["ui", "web-game"].includes(domain) ? "the running interface or a test" : "a render or the app itself"}:\n${list(domain, "coder", Boolean(task.snapshot.assets))}\nA reminder, not a gate: submit when they hold.`
  return store.withStoreLock(async () => {
    const record = await records.read(`${taskID}.json`) ?? { version: 1, taskID }
    if (record.coder) return record.coder.key === key ? record.coder.text : undefined
    await records.write(`${taskID}.json`, { ...record, coder: { key, text, at: Date.now() } })
    return text
  })
}

/**
 * Main's note at a checkpoint, or undefined. key names this delivery (a tool call or a message), so
 * the same delivery asked again gets the same text. At most one note per cooldown (settings.minutes);
 * by priority: criterion, a visual goal criterion ({ key, id, text }) main records as passing; accept,
 * a visual task main integrates now; a step back once settings.tasks tasks merged since main's last note;
 * or the visual tasks merged since then. A task, or a criterion revision, is the subject of one note.
 * inContext(domain) says whether main's context still holds that checklist: then it is named, not repeated.
 */
export async function mainAngles(store, { sessionID, key, settings, accept, criterion, tasks = () => store.tasks(), inContext = async () => false, now = Date.now() }) {
  if (settings.mode === "off") return
  // Suppress coordinator review-angle prompts outside an active explicit owner goal so capped
  // requests do not trigger follow-up expansion prompts from wakes or tool results.
  if (!await hasActiveOwnerGoal(store.workspace)) return
  const records = store.records("review-angles")
  const name = `main-${digest(sessionID)}.json`
  const prior = await records.read(name)
  if (prior?.key === key) return prior.text
  if (prior && now - prior.at < settings.minutes * 60000) return
  const covered = new Set(prior?.covered ?? [])
  const merged = (await tasks()).filter((task) => task.state === "merged" && task.coordinator.sessionID === sessionID && !covered.has(task.id))
  const rendered = await renderedTasks(store)
  const visual = merged.map((task) => ({ task, domain: taskDomain(task, rendered) })).filter((item) => item.domain !== "code")
  const first = visual[0]?.domain
  const plan = criterion && (VISUAL.test(criterion.text) || UI_GOAL.test(criterion.text) || WEB_GAME.test(criterion.text)) && !prior?.criteria?.includes(criterion.key) ? { kind: "criterion", domain: GAME.test(criterion.text) ? "game" : WEB_GAME.test(criterion.text) ? "web-game" : UI_GOAL.test(criterion.text) ? "ui" : SOLID.test(criterion.text) ? "3d" : "code" }
    : accept && !covered.has(accept.id) && taskDomain(accept, rendered) !== "code" ? { kind: "accept", domain: taskDomain(accept, rendered), tasks: [accept], merging: true }
    : merged.length >= settings.tasks ? { kind: "step-back", domain: first ?? "code" }
    : first ? { kind: "accept", domain: first, tasks: visual.filter((item) => item.domain === first).map((item) => item.task), merging: false }
    : undefined
  if (!plan) return
  // A UI reminder cannot also discharge a model inspection, or vice versa.
  const deferred = new Set(visual.filter((item) => item.domain !== plan.domain).map((item) => item.task.id))
  const full = !await inContext(plan.domain).catch(() => false)
  const these = full ? "these angles" : "the review angles listed earlier"
  const angles = full ? `\n${list(plan.domain, "main", Boolean(plan.tasks?.every((task) => task.snapshot.assets)))}` : ""
  const text = {
    criterion: () => `[Review angles] Before counting ${criterion.id} met ("${clip(criterion.text, 160)}"), look at it from ${these}; record failing evidence or start a task for any that does not hold.${angles}`,
    accept: () => `[Review angles] ${["game", "web-game"].includes(plan.domain) ? "Game" : plan.domain === "ui" ? "UI" : "3D"} work ${plan.merging ? "merging" : "merged"}: ${plan.tasks.slice(0, 4).map((task) => `"${clip(task.title, 80)}"`).join(", ")}${plan.tasks.length > 4 ? ` and ${plan.tasks.length - 4} more` : ""}. Look at it from ${these}, in the running app as well as in its ${{ game: "export shots", "web-game": "gameplay frames", ui: "responsive views" }[plan.domain] ?? "renders"}; start a follow-up task for anything missing.${angles}`,
    "step-back": () => `[Review angles] Step back: ${merged.length} task${merged.length === 1 ? "" : "s"} merged since the last look. Does the whole ${{ "3d": "scene", game: "game", "web-game": "game", ui: "interface" }[plan.domain] ?? "work"} hold together from ${these}? Start a follow-up task for what does not.${angles}`,
  }[plan.kind]()
  return store.withStoreLock(async () => {
    const current = await records.read(name)
    if (current?.key === key) return current.text
    // Another checkpoint took this window meanwhile.
    if (current?.at !== prior?.at) return
    await records.write(name, { version: 1, sessionID, key, text, at: now,
      covered: [...covered, ...merged.map((task) => task.id).filter((id) => !deferred.has(id)), ...plan.merging ? [accept.id] : []].slice(-500),
      criteria: [...prior?.criteria ?? [], ...plan.kind === "criterion" ? [criterion.key] : []].slice(-100) })
    return text
  })
}

/** Whether a new message is NurelCode's team wake: its synthetic [Team] text, never the user's words. */
export function teamWake(output) {
  const words = output.parts.find((part) => part.type === "text" && !part.synthetic)?.text?.trimStart()
  return words === undefined ? output.parts.some((part) => part.type === "text" && part.synthetic && part.text.trimStart().startsWith("[Team]")) : words.startsWith("[Team]")
}

/**
 * Main's due note as a synthetic part for NurelCode's own team wake ([Team] mail), never for the
 * user's own words; undefined when nothing is due. The caller adds it to the message. registry is
 * the registry file, read only for a wake.
 */
export async function wakeAngles({ store, client, directory, registry, tasks }, hook, output) {
  if (!teamWake(output)) return
  const messageID = hook.messageID ?? output.message.id
  const settings = angleSettings(await loadRegistry(registry).catch(() => undefined))
  const text = await mainAngles(store, { sessionID: hook.sessionID, key: messageID, settings, tasks,
    inContext: (domain) => inSessionContext(client, { sessionID: hook.sessionID, directory, marker: marker(domain) }) })
  return text ? transcript.notePart({ sessionID: hook.sessionID, messageID }, text) : undefined
}

/**
 * Main's due note after one of its checkpoint tools, for its result: workflow_task_integrate on a 3D
 * task, or workflow_goal_record recording passing evidence for a visual criterion.
 */
export async function toolAngles({ store, client, directory, registry }, call, output) {
  const accept = call.tool === "workflow_task_integrate" ? await store.task(call.args?.task_id) : undefined
  // The recorded evidence is the result's first line; other plugins' notes may follow it.
  const evidence = call.tool === "workflow_goal_record" && call.args?.type === "evidence" ? parsed(output.output.split("\n")[0]) : undefined
  const met = evidence?.outcome === "pass" ? (await loadGoal(store.workspace)).criteria.find((item) => item.id === evidence.criterion) : undefined
  if (!accept && !met) return
  return mainAngles(store, { sessionID: call.sessionID, key: call.callID, settings: angleSettings(await loadRegistry(registry).catch(() => undefined)), accept,
    criterion: met && { key: `${met.id}:${evidence.rev}`, id: met.id, text: met.text },
    inContext: (domain) => inSessionContext(client, { sessionID: call.sessionID, directory, marker: marker(domain) }) })
}

/**
 * Whether a session's context still holds marker: met in its messages, newest first, before a
 * compaction that summarized what came earlier. Reads at most pages of 50 within timeoutMs; an
 * unsure read counts as not holding it, so the checklist is given in full.
 */
export async function inSessionContext(client, { sessionID, directory, marker, pages = 20, timeoutMs = 1500 }) {
  const scan = async (signal) => {
    let before
    for (let page = 0; page < pages; page++) {
      const listed = await transcript.messagePage(client, { sessionID, directory, limit: 50, before, signal })
      if (!listed) return false
      const decided = contextHolds(listed.messages, marker)
      if (decided !== undefined) return decided
      before = listed.before
      if (!before) return false
    }
    return false
  }
  return withTimeout(timeoutMs, (signal) => Promise.race([scan(signal), new Promise((resolve) => signal.addEventListener("abort", () => resolve(false), { once: true }))])).catch(() => false)
}

/**
 * For messages oldest first: true when marker appears after their last compaction, false when a
 * compaction comes after it (or with no marker before it), undefined when neither is here.
 */
export function contextHolds(messages, marker) {
  const names = (message) => (message.parts ?? []).some((part) => String(part.type === "text" ? part.text : part.type === "tool" ? part.state?.output ?? "" : "").includes(marker))
  const decisive = messages.findLast((message) => names(message) || transcript.isSummary(message.info) || transcript.isCompactionUser(message))
  return decisive && names(decisive)
}

/** The line that shows main's checklist for domain is in a context. */
export function marker(domain) {
  return `- ${ANGLES[domain]("main")[0]}`
}

function list(domain, role, assets = false) {
  return ANGLES[domain](role, assets).map((line) => `- ${line}`).join("\n")
}

function parsed(text) {
  try { return JSON.parse(text) } catch { return undefined }
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex")
}

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}
