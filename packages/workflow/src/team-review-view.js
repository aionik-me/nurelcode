import { MOTION_WALL_MS, checkActions, localURL } from "./app-view.js"
import { shootApp, viewArgs } from "./app-shot.js"
import { stat } from "node:fs/promises"
import { recordShot, shotFile, shotTask } from "./screenshots.js"
import { SERVE_START_MS, serveCheckout, pagePath } from "./serve-checkout.js"
import { logTeam } from "./team-log.js"
import { gateCheckoutSubject } from "./team-gate-environment.js"
import { readReview } from "./team-review-record.js"
import { reviewToolEvidence } from "./team-review-input.js"
import { checkoutExtras, restoreReviewCheckout, verifyReviewWorktree } from "./team-review-worktree.js"
import { resolveServe } from "./test-tiers.js"
import { visualTargets } from "./visual-targets.js"
import { reportAt } from "./run-window.js"

// A reviewer's look at the exact candidate it reviews (workflow_review_view). The reviewer runs no
// command and writes nothing: NurelCode starts the project's serve command (src/test-tiers.js
// resolveServe) in the review checkout itself, on a free loopback port, at the machine's lower
// priority and in its slot like a review's setup, waits until it listens, takes the screenshot with
// the app view (src/app-shot.js), then stops the command's whole process group, puts back what it
// wrote in the checkout and verifies the checkout against the candidate as before reviewer
// inference. The shot is recorded with its task, review round, reviewer and candidate commit, so
// it shows under that review in /screens and the review gallery. A Godot project without a serve
// command is exported to the web instead, while the Godot plugin is ready, and that build is served
// for the shot as workflow_godot export serves it (src/plugins/godot/run.js lookAtGodotBuild).

// The app view's own limit before its scripted waits (src/app-view.js), and room to describe the
// shot and stop the server.
const VIEW_MS = 30000
const MARGIN_MS = 15000
// A Godot web export's time limit and its engine's start (src/plugins/godot/run.js).
const BUILD_MS = 6 * 60000
// The view running in each review checkout, settled, by review id.
const views = new Map()
// The shot's description, for the user too, when no vision model looked at it.
const UNSEEN = "No vision model is configured, so nobody described this screenshot."

/**
 * The tool for a detached review Instance: only its registered reviewer's current pending call, on
 * a review still being reviewed, within the review input's deadline.
 */
export function reviewViewTool({ tool, directory, store, reviewRunner, client, machine, registry, plugins = [], runWindow }) {
  const z = tool.schema
  const godot = plugins.includes("godot")
  // Local to this detached review. No persisted approval or cross-round evidence.
  const captures = new Map()
  return tool({
    description: `Render the exact review candidate on loopback using its serve command or built-in index.html preview${godot ? " or a Godot web export" : ""}. Cite screens: <id>. Give a question. Reuse identical static shots unless fresh is needed. For motion use actions and several frames. Check UI as-is and geometry scene-only. Frame detail via camera keys, a focus query, region or scale 2.`,
    args: {
      ...(godot ? { godot_project: z.string().max(2000).describe("Build this candidate Godot project folder instead of the serve command. Use . for the root. Cite a running view per game changing both models and scenes.").optional() } : {}),
      path: z.string().max(2000).describe("The page's path on the served app, default /, for example /login?tab=2").optional(),
      journey_to: z.string().max(200).describe("For long routes replay test/journey.json through this checkpoint name. Give only journey_to and question. Captures one frame. Check gameplay separately.").optional(),
      ...viewArgs(z),
      fresh: z.boolean().describe("Capture again to check a time-dependent change. Explain why in question.").optional(),
    },
    async execute(args, context) {
      const actor = await store.actor({ sessionID: context.sessionID, directory })
      const evidence = await reviewToolEvidence({ reviewRunner, client }, actor, { callID: context.callID, tool: "workflow_review_view" })
      const current = await store.withStoreLock(() => readReview(store, actor.reviewID, { states: ["reviewing"] }))
      const review = await gateCheckoutSubject(store, current.task, current.review)
      const bound = await reviewRunner.current(actor, evidence.userID)
      if (args.fresh && !args.question?.trim()) throw new Error("Give the reason for the fresh capture in question.")
      const result = await viewCandidate({ store, machine, registry, review, args, context, deadlineAt: bound.due, godot, captures, runWindow })
      await reviewRunner.current(actor, evidence.userID)
      return JSON.stringify(result, null, 2)
    },
  })
}

/**
 * Serves the candidate of `review` from its checkout and looks at it (args as the tool's), within
 * deadlineAt; the serve command has startMs to listen. Without a serve command, with godot (the
 * Godot plugin is ready) a Godot project in the checkout is exported to the web and served instead,
 * with find finding Godot. Resolves what the reviewer gets; refuses before anything starts when the
 * project has neither, the path is not a page path, or the checkout no longer matches the candidate.
 * The shot is recorded even when the checkout cannot be put back; the error then says so. Views of
 * one review run one at a time.
 */
export async function viewCandidate(options) {
  if (options.args?.actions !== undefined) checkActions(options.args.actions)
  // The runtime may run a step's tool calls together. A second server's files would count as the
  // first view's to put back, removed while that server still runs.
  const turn = (views.get(options.review.id) ?? Promise.resolve()).then(() => lookAtCandidate(options))
  const settled = turn.then(() => undefined, () => undefined)
  views.set(options.review.id, settled)
  void settled.then(() => { if (views.get(options.review.id) === settled) views.delete(options.review.id) })
  return turn
}

async function captureIdentity(workspace, frames) {
  const files = await Promise.all(frames.map(async (name) => {
    const file = await shotFile(workspace, name)
    if (file instanceof Error) return
    const info = await stat(file).catch(() => undefined)
    if (info?.isFile()) return [info.dev, info.ino, info.size, info.mtimeMs]
  }))
  return files.every(Boolean) ? JSON.stringify(files) : undefined
}

async function lookAtCandidate({ store, captures, machine, registry, review, args, context = {}, deadlineAt, env = process.env, startMs = SERVE_START_MS, godot = false, find, runWindow }) {
  const serve = await resolveServe(store.workspace, { checkout: review.directory, env })
  if (serve.refusal) throw new Error(`${serve.refusal} Say in your findings that the UI was not checked in review, and review the code.`)
  // Explicit game selection overrides an app server. Setting serve to none turns
  // serving off, Godot's web build too.
  const selected = args.godot_project !== undefined
  const builder = godot && (serve.command ? selected : !serve.source || serve.staticIndex) ? await import("./plugins/godot/run.js") : undefined
  const built = Boolean(builder && (selected || (await builder.findProjects(review.directory)).length))
  if (!serve.command && !serve.staticIndex && !built) throw noServe(serve)
  const page = pagePath(args.path)
  await verifyReviewWorktree(store.workspace, review)
  // Do this inside the serialized turn after validating the checkout. Motion, actions
  // and multi-frame measurements always run. Replays cannot stand in for fresh probes.
  context.abort?.throwIfAborted()
  if (Date.now() >= deadlineAt) throw new Error("The review's time is up; no server was started")
  const checkpoint = args.journey_to !== undefined && await candidateCheckpoint(review.directory, args, serve, context.abort)
  const key = captures && !checkpoint && !args.actions?.length && !args.scenario && !args.expectations && (args.frames ?? 1) === 1
    ? JSON.stringify([review.id, review.candidate.commit, context.sessionID, serve.command, built,
      Object.entries(args).filter(([name]) => name !== "fresh").sort(([a], [b]) => a.localeCompare(b))]) : undefined
  const prior = key && captures.get(key)
  if (prior && !args.fresh && await captureIdentity(store.workspace, prior.frames) === prior.identity)
    return { ...prior.result, reused: true }
  if (key) captures.delete(key)
  if (captures?.size && !args.question?.trim() && !args.scenario)
    throw new Error("Name the new state or behavior to verify in question, or cite the earlier shot.")
  const owner = await shotTask(store.workspace, { sessionID: context.sessionID, directory: review.directory, taskID: review.taskID })
  const before = await checkoutExtras(review)
  const scripted = checkpoint ? checkpoint.reserveMs : (args.actions ?? []).reduce((sum, step) => sum + (step.type === "wait" ? step.ms ?? 0 : 0), 0) + ((args.frames ?? 1) - 1) * (args.interval_ms ?? 500)
  // A motion scenario may take its whole wall-time budget (src/app-view.js), within the review's own deadline.
  const motion = args.scenario !== undefined || args.expectations !== undefined ? MOTION_WALL_MS : 0
  const deadline = Math.min(deadlineAt, checkpoint && runWindow?.explicit ? reportAt(runWindow) : Infinity,
    Date.now() + (built ? BUILD_MS : startMs) + VIEW_MS + (args.wait_ms ?? 2500) + scripted + motion + MARGIN_MS)
  if (checkpoint && deadline - Date.now() < checkpoint.minimumMs + MARGIN_MS)
    throw new Error(`Checkpoint replay needs at least ${checkpoint.minimumMs} ms plus browser and review time. Report the unverified route in your findings.`)
  if (deadline <= Date.now()) throw new Error("The review's time is up; no server was started")
  // The motion spec is the candidate's, read from the review checkout.
  const targets = visualTargets(await store.task(review.taskID), review)
  const phone = args.width <= 480 && targets.some((target) => target.kind === "phone")
  const pairTap = (args.width ?? 390) <= 480 && (args.frames ?? 1) === 1 && (args.overlays ?? "as-is") === "as-is"
    && !args.hide?.length && !args.region && !args.scenario && !args.expectations && args.actions?.findLast((step) => step.type !== "wait")?.type === "tap"
    && targets.some((target) => ["touch", "change"].includes(target.kind))
  const shoot = (url, shotArgs) => shootApp({ workspace: store.workspace, registry, context: reviewerContext(context), url,
    args: pairTap ? { ...shotArgs, width: shotArgs.width ?? 390, height: shotArgs.height ?? 844, overlays: "as-is" }
      : checkpoint ? { ...shotArgs, overlays: "as-is", lens: "both" } : shotArgs, pairTap, unseen: UNSEEN,
    checkout: review.directory, candidate: review.candidate.tree, phone: phone || pairTap, verifyAssets: targets.length > 0, deadline, checkpoint })
  const looked = built
    ? await builder.lookAtGodotBuild({ directory: review.directory, project: args.godot_project, page, args, look: shoot, env, machine, deadline, signal: context.abort, strict: Boolean(checkpoint), ...(find ? { find } : {}) })
      .then((found) => ({ shot: found.shot, godot: { project: found.project } }), (error) => ({ error }))
    : await lookAtServed({ machine, workspace: store.workspace, review, args, page, serve, shoot, deadline, signal: context.abort, env, startMs })
  const restored = await restoreReviewCheckout(store.workspace, review, before).then((paths) => ({ paths }), (error) => ({ error }))
  if (looked.error) throw restored.error ? new Error(`${looked.error.message}. The review checkout no longer matches the candidate either: ${restored.error.message}`) : looked.error
  const id = looked.shot.id
  const source = built ? { godot: looked.godot } : { serve: looked.serve }
  const recorded = await recordShot(store.workspace, id, { source: "review", agent: review.reviewer.agent, session: context.sessionID ?? null, message: context.messageID ?? null,
    call: context.callID ?? null, ...owner, candidate: { commit: review.candidate.commit, tree: review.candidate.tree }, ...source,
    restored: restored.paths ?? [], ...(restored.error ? { checkout: restored.error.message } : {}), ...(looked.warning ? { warning: looked.warning } : {}), ...looked.shot.fields })
  await logTeam(store.directory, { type: "note", task: review.taskID, review: review.id, from: review.reviewer.agent,
    detail: `${review.reviewer.agent} took a screenshot of candidate ${review.candidate.commit.slice(0, 10)} ${built ? `built for the web from its Godot project ${looked.godot.project}` : serve.staticIndex ? "using the built-in index.html preview" : `served by \`${serve.command}\``} (screens: ${id})${looked.warning ? `. ${looked.warning}` : ""}` })
  if (restored.error) throw new Error(`The screenshot was taken (screens: ${id}), but the review checkout no longer matches the candidate: ${restored.error.message} This review cannot approve the candidate; say so in your findings.`)
  const shown = looked.shot.fields
  const result = looked.shot.result
  const answer = { shot: id, cite: `screens: ${id}`, candidate: review.candidate.commit, url: shown.url, title: shown.title, ...(result.subject ? { subject: result.subject } : {}), description: shown.description,
    ...(result.probe ? { probe: result.probe } : {}),
    ...(checkpoint ? { checkpoint: checkpoint.info, scope: "Single candidate frame. Verify normal gameplay and the integrated build separately." } : {}),
    ...(shown.hidden ? { hidden: shown.hidden } : {}), ...(result.overlays ? { overlays: result.overlays } : {}),
    ...(recorded.images.length ? { images: recorded.images } : {}),
    ...(shown.visualReview ? { visualReview: shown.visualReview } : {}),
    ...(shown.description === UNSEEN || ["unavailable", "diagnostic"].includes(shown.visualReview?.status) ? { note: "Judge from the title and what the page reported, and say in your findings that the rendering itself was not seen." } : {}),
    ...(shown.motion ? { motion: shown.motion, frames: shown.times.length } : {}), ...(result.trace ? { trace: result.trace } : {}),
    consoleErrors: shown.consoleErrors, consoleWarnings: shown.consoleWarnings, pageErrors: shown.pageErrors, failedRequests: shown.failedRequests,
    ...(built ? { godot: { project: looked.godot.project, build: "its debug web export, built in the review checkout and removed again" } } : { serve: { command: serve.command, source: serve.source } }),
    ...(restored.paths.length ? { restored: restored.paths.slice(0, 20), restoredNote: `${built ? "Godot's export" : "The serve command"} wrote these in the review checkout; NurelCode put the checkout back.${built ? "" : " Mention it if the app should not write there."}` } : {}),
    ...(looked.warning ? { warning: looked.warning } : {}) }
  if (key && !answer.warning && !shown.diagnostic && !shown.probe && !result.probe &&
    ![shown.pageErrors, shown.consoleErrors, shown.failedRequests].some((items) => items?.length)) {
    const identity = await captureIdentity(store.workspace, recorded.frames)
    if (identity) {
      if (captures.size >= 16) captures.delete(captures.keys().next().value)
      captures.set(key, { identity, frames: recorded.frames, result: answer })
    }
  }
  return answer
}

async function candidateCheckpoint(directory, { journey_to, question, ...options }, serve, signal) {
  if (!question?.trim() || Object.keys(options).length)
    throw new Error("Give only journey_to and question. The candidate supplies the entry point, inputs and viewport.")
  if (serve.listener === "any") throw new Error("Checkpoint replay needs the project's own listener.")
  const { reviewCheckpoint } = await import("./play-journey.js")
  return reviewCheckpoint(directory, journey_to, signal)
}

// The serve command in the review checkout, started on a free port in its slot, shot once it listens
// and stopped with its process group: { shot } or { error }, with the port and a warning when its
// processes may not all have stopped.
async function lookAtServed({ machine, workspace, review, args, page, serve, shoot, deadline, signal, env, startMs }) {
  const served = await serveCheckout({ machine, workspace, directory: review.directory, serve, deadline, signal, env, startMs, advice: "or say in your findings that the UI was not checked" },
    (base) => shoot(localURL(new URL(page, base).href), args))
  return { ...served.error ? { error: served.error } : { shot: served.value }, serve: served.serve, ...served.warning ? { warning: served.warning } : {} }
}

function noServe(serve) {
  return new Error(`This project has no serve command${serve.source ? ` (it is turned off in ${serve.source})` : ""}, so the candidate cannot be served for a screenshot: NurelCode serves it only with serve in .nurel/testing.json or a dev, start or serve script in the candidate's package.json. Say in your findings that the UI was not checked in review, and review the code.`)
}

// A reviewer cannot be asked anything: without a browser on this machine, the user installs one.
function reviewerContext(context) {
  return { abort: context.abort, metadata: (value) => context.metadata?.(value),
    ask: () => Promise.reject(new Error("a reviewer cannot ask the user; the user can run nurelcode plugin add browser")) }
}
