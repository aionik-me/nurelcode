import { createHash, randomUUID } from "node:crypto"
import { access, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises"
import http from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { checkActions } from "../../app-view.js"
import { shootApp, viewArgs } from "../../app-shot.js"
import { escapeRegExp } from "../../escape-regexp.js"
import { withLock } from "../../lock.js"
import { listShots, recordShot, shotTask } from "../../screenshots.js"
import { listServices } from "../../services.js"
import { keepFile } from "../../spill.js"
import { runBoundedCommand } from "../../team-command.js"
import { runGit } from "../../team-worktree.js"
import { findGodot, GODOT, missingTemplates, OWN_GODOT, PROJECT_FILE, readGodot } from "./install.js"

// workflow_godot: one Godot 4 action on a project in the caller's folder (main's project, a coder's
// task worktree) with NurelCode's own Godot (./install.js), each run as
//   godot --headless --log-file LOG --path PROJECT ...
// in its own process group at the machine's lower priority, stopped with that whole group at its
// time limit. check imports the project when its import cache (.godot) is stale and loads every
// script and scene through check.gd for Godot's own errors, with a lint for Godot 3 idioms; script
// runs a SceneTree script; scene reads a .tscn or .tres without Godot; export builds the debug web
// version into the workspace's .nurel/godot/web (a link per project names its newest), serves it on
// a free loopback port and shoots it the way workflow_app_view does (src/app-shot.js shootApp),
// recorded for the task whose reviewer then reads it; audit and test run audit.gd and runner.gd,
// whose JSON reports they read. Imports and exports of one project hold its lock, so two never
// share its .godot; an export and a test run also hold one of the machine's heavy-command slots.
// docs answers from the class reference of this Godot (./docs.js), built once per version outside
// any project.

const ACTIONS = ["check", "script", "scene", "export", "audit", "test", "docs"]
export const LIMITS = { timeoutSeconds: { check: 300, script: 120, export: 300, audit: 180, test: 300, docs: 180 }, scripts: 400, scenes: 150, references: 1000, builds: 3, files: 20000 }
// Which arguments each action reads besides action, path, timeout_seconds and task_id: any other is
// refused by name, so no question or frame count goes unused. Kept as strings: a quoted runtime tool
// name (question is one) counts against the engine boundary.
const USES = { check: [], script: "script args".split(" "), scene: ["scene"], export: "frames question lens probe actions wait_ms interval_ms width height".split(" "),
  audit: "scene frames track play args".split(" "), test: "args question".split(" "), docs: ["query", "kind"] }
const ARGUMENTS = "action path script args scene frames track play question lens probe actions wait_ms interval_ms width height query kind timeout_seconds".split(" ")
// The shot arguments export passes on as workflow_app_view takes them, wait_ms counted from the engine's
// start; its page-only ones (hide, overlays) and its capture details (scale, region) are not taken.
const SHOT = "wait_ms interval_ms width height".split(" ")
const DOC_KINDS = ["class", "method", "property", "signal", "constant", "enum"]
const OUTPUT_BYTES = 1024 * 1024
const KILL_GRACE_MS = 2000
// A script stopped by an error never reaches quit(), and Godot then idles until its time limit:
// after a script error, this long without output ends the run.
const STALL_MS = 5000
// A run's log past LOG_BYTES stops the run: a script printing every frame would otherwise fill the temp
// disk for as long as it may run (what the result shows of its output is kept to OUTPUT_BYTES anyway).
const LOG_BYTES = 64 * 1024 * 1024
// What one look at a run's log reads at most: a log growing faster is read over several looks.
const LOG_READ_BYTES = 1024 * 1024
// The web build fetches and compiles its engine after the page's load event: the shot waits until
// it has started (GODOT_STARTED), at most START_MS, then lets its first frames draw.
const START_MS = 60000
const SETTLE_MS = 500
// A build still being written after this long was left by an export that crashed: none runs past its 1800 s limit.
const ABANDONED_MS = 3600 * 1000
// Whether Godot's web engine has started, in the page: Godot's HTML shell removes its #status
// overlay once startGame resolves, and the engine sizes its canvas (300×150 until then). A notice the
// shell shows instead (missing WebGL 2, a failed download) is why it cannot start, given as text.
const GODOT_STARTED = `(() => {
  const notice = document.getElementById("status-notice")
  if (notice && getComputedStyle(notice).display !== "none" && notice.textContent.trim()) return notice.textContent.trim()
  const canvas = document.querySelector("canvas")
  return typeof Engine !== "undefined" && !document.getElementById("status") && Boolean(canvas) && !(canvas.width === 300 && canvas.height === 150)
})()`
const TAIL = 1500
const SCRIPT_CHARS = 200000
const MARKER = path.join(".godot", "nurelcode-import.json")
// The files Godot imports, keeping a .import beside each and the imported form in .godot/imported:
// images, 3D scenes, audio and fonts. A .blend imports only with Blender set in the editor, which
// NurelCode's Godot is not, so it is left out.
const IMPORTED = new Set("png jpg jpeg webp svg bmp tga exr hdr dds ktx glb gltf obj fbx dae wav ogg mp3 ttf otf woff woff2 fnt font".split(" "))
const CHECK = fileURLToPath(new URL("./check.gd", import.meta.url))
const AUDIT = fileURLToPath(new URL("./audit.gd", import.meta.url))
const RUNNER = fileURLToPath(new URL("./runner.gd", import.meta.url))
const HERE = path.dirname(CHECK)
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm", ".pck": "application/octet-stream", ".png": "image/png", ".svg": "image/svg+xml", ".json": "application/json" }
const NEW_PROJECT = "A Godot 4 project starts with a project.godot such as: config_version=5, then [application] with config/name=\"Game\" and run/main_scene=\"res://main.tscn\", and [rendering] with renderer/rendering_method=\"gl_compatibility\", the renderer of the web build."
const MAIN_LOOP = "A workflow_godot script runs as Godot's main loop, so it extends SceneTree (or MainLoop), never Node: do the work in _initialize(), add nodes to a root you build, and end with quit(). To see a scene run, export it; to step its physics, audit it."
const NO_TESTS = "No tests: put them in res://test/**/test_*.gd, each a script whose func test_x(t) checks with t.ok(condition, message), t.eq(actual, expected), t.near(actual, expected, tolerance) and t.fail(message); a test may await. Files ending in _test.gd work too."
const GODOT3 = "These lines are Godot 3; Godot 4.7 rejects or changes them. Replace each with the form after →, then check again."
const UNSEEN = "No vision model is configured, so nobody described the web build. Judge it from its console errors and probe, and say that its look was not checked."
// Godot's errors for a name it does not know, which a guessed API causes.
const UNKNOWN = /not declared in the current scope|Could not find (?:type|base class)|not found in base|Cannot find (?:member|property)|Nonexistent function/
// Godot's lines for a resource it cannot load (a model never imported, a path that is wrong): errors
// wherever they show, in the export's output or the page's console, whatever level they are printed at.
const LOAD_FAILURE = /Invalid scene: root node|No loader found|Failed loading resource|Cannot open file|Resource file not found/
const LOAD_NOTE = "The game could not load some resources: a model, texture or sound loads only once imported, and on main only with its .import committed. Run check, which imports them and names each path that cannot load, fix those, then export again."
const LOOK_UP = "Some names are not Godot's: look each up with action docs (its class, or Class.member) instead of guessing."

// workflow_godot's whole description: how to call each action and the Godot 4 rules. Who builds the
// game reads it with the tool (coders, and main without coders); main with coders, who hands that work
// to them, reads GODOT_CONTRACT and gets it with its first run's result (src/godot-plugin.js).
export const GODOT_MANUAL = `Run Godot 4.7 headless (never godot in Bash). No editor/template searches. Verify web via export. Look up Godot APIs with action docs before writing code or browsing; it answers for the installed ${GODOT.version}. Use typed GDScript (no C# for web), @export, @onready, await, CharacterBody velocity then move_and_slide() without arguments, instantiate(), signal.connect(callable), InputMap actions and movement in _physics_process(delta).
check compiles .gd/.tscn. scene reads .tscn/.tres. script runs SceneTree (_initialize then quit). Autoloads via root.get_node("GameState"). Check ok and assertions even on exit 0. audit checks physics and materials, --markers A,B navigation. Inspect maps in export.
Replay {"action":"audit","track":"Player","play":"ui_right:30,-:15","frames":45}. Predict motion, contact and state. args ["--watch",".:score,Player:health","--at","0,15,45"]. Use --realtime for wall clocks. Keep CollisionShape3D under its body, including a StaticBody3D floor. Isolate debris from gameplay collisions.
test runs res://test/test_*.gd and *_test.gd. test_x(t) can await, use t.ok/eq/near/fail. For first outcome wins use await t.terminal_cases(reset, {"won":win,"lost":lose}, current_state, events) with zero-arg callables and actual signal events. Save test/replays.json e.g. [{"name":"walk","track":"Player","front":"Model:+Z","phases":[{"hold":"key/Right","ticks":30,"expect":{"direction":"right","facing":"along","grounded":true,"x":[0.99,1.01]}},{"hold":"-","ticks":15,"expect":{"travel":[0,0.01]}}]}]. Test all keys vs camera and actual art axis. Use opposite for reverse, sideways for strafe. Set limits from brief. Check state and {"changes":{"Player:score":1}}. Require {"model":"res://models/hero.glb","clearView":true,"inFrame":true} for imported actors. Measure peakSpeed, peakAcceleration, peakTurnRate, maxDrift, wheelRadius with peakSlip, spanTo with minSpan/maxSpan. See nurelcode help godot for render checks. Test args ["--replay","walk"] isolate failures. Fix, rerun all. Apply known fixes together, then export once to verify the batch. Reuse journey frames with a test question.`

const GODOT_CONTRACT = "Godot 4.7 headless (never godot in Bash). check imports and compiles. audit tests physics and controls. export builds and screenshots the web game. First result includes the manual."

// Keep machine-specific status in results so a coder's tool schema stays stable. External editors
// choose their own template directory, and only a real export proves the build works.
export async function templateHint(env = process.env) {
  const record = env.NURELCODE_GODOT ? undefined : await readGodot({ env }).catch(() => undefined)
  if (!record) return "Use workflow_godot export to check web support. Template availability is unknown. Skip filesystem searches."
  const missing = await missingTemplates(record)
  if (missing.length) return `workflow_godot uses ${record.label}. Report missing web templates to main (${missing.join(", ")}). Skip filesystem searches.`
  return `workflow_godot uses ${record.label} with web templates present. Skip filesystem searches. Verify with export.`
}

/**
 * The tool's description and arguments, shared by main's plugin and the coder's task tools. manual:
 * the description holds the actions in full and the Godot 4 rules (GODOT_MANUAL), else only the call contract.
 */
export function godotTool(z, { taskID = false, manual = true } = {}) {
  const view = viewArgs(z, { canvas: true })
  return {
    description: manual ? GODOT_MANUAL : GODOT_CONTRACT,
    args: {
      action: z.enum(ACTIONS).describe("check, script, scene, export, audit, test or docs"),
      path: z.string().max(1000).describe("Folder with project.godot. Auto-detected for one project.").optional(),
      script: z.string().max(SCRIPT_CHARS).describe("script: .gd path (res:// or relative) or GDScript source").optional(),
      args: z.array(z.string().max(1000)).max(32).describe("script: OS.get_cmdline_user_args(). audit: --markers A,B. test: --filter NAME or --replay NAME [--repeat 1-8]").optional(),
      scene: z.string().max(1000).describe("scene or audit: .tscn path, default main. scene also reads .tres").optional(),
      frames: z.number().int().min(1).max(3600).describe("audit: physics frames to step, default 120; export: screenshots to take, 1-8, default 1").optional(),
      track: z.string().max(1000).describe("audit: Node2D/3D path from scene root (. for root)").optional(),
      play: z.string().max(1000).describe("audit with track: 1-16 action:ticks or key/W:30 phases, + chord, - idle. frames >= total ticks.").optional(),
      question: view.question.describe("export or full test: inspect captured frames for appearance and continuity"), lens: view.lens.describe("export only: look, physical or both"),
      probe: z.string().max(1000).describe("export: JavaScript expression after capture, e.g. a JavaScriptBridge report").optional(),
      actions: view.actions.describe("export only: browser keys like ArrowRight. For ui_right use audit with play."),
      wait_ms: z.number().int().min(0).max(10000).describe("export: extra time after the engine starts, default 500").optional(),
      interval_ms: view.interval_ms, width: view.width, height: view.height,
      query: z.string().max(200).describe("docs: a class, Class.member or words").optional(),
      kind: z.enum(DOC_KINDS).describe("docs: only this kind").optional(),
      timeout_seconds: z.number().int().min(10).max(1800).describe("Time limit for each Godot run").optional(),
      ...(taskID ? { task_id: z.string().describe("The team task whose project this checks (task-…), if any").optional() } : {}),
    },
  }
}

/**
 * Why workflow_godot's arguments as the model sent them are refused, or undefined: a key it does not
 * take (task_id only with taskID), or one its action does not read. The runtime drops unknown keys
 * before a tool runs, so the tool hooks ask this of the raw arguments (src/godot-plugin.js,
 * src/team-tool-hooks.js), and planGodot asks it again.
 */
export function godotArgsRefusal(args, { taskID = false } = {}) {
  if (args?.action === "script" && /\.gd$/i.test(args.path) && !args.script)
    return "Use script for the .gd file. Set path to the folder containing project.godot or omit it for a single project."
  if (args?.action === "export" && Array.isArray(args.actions) && args.actions.some((step) => step?.selector !== undefined))
    return "Godot draws its controls on a canvas. Click with integer x and y instead of a CSS selector."
  const known = [...ARGUMENTS, ...(taskID ? ["task_id"] : [])]
  const unknown = Object.keys(args ?? {}).filter((key) => !known.includes(key))
  if (unknown.length) return `workflow_godot has no argument ${unknown.join(", ")}: it takes ${known.join(", ")}. Nothing ran; call it again with those.`
  const unused = Object.keys(args ?? {}).filter((key) => ARGUMENTS.includes(key) && !["action", "path", "timeout_seconds"].includes(key) && USES[args.action] && !USES[args.action].includes(key))
  if (unused.length) return `${unused.join(", ")} ${unused.length === 1 ? "is" : "are"} not read by action ${args.action}, which takes ${[...USES[args.action], "path", "timeout_seconds"].join(", ")}. Nothing ran; call it again without ${unused.length === 1 ? "it" : "them"}.`
}

/**
 * One workflow_godot call in `directory` (main's workspace or a coder's worktree), with export shots
 * recorded in `workspace`'s screenshots and builds in its .nurel/godot. args are the tool's;
 * requester ("main" or "coder") words the answer when Godot is missing; agent is who a shot is
 * recorded for; native says the caller's own model reads images. base is a commit whose changes
 * check takes first (a coder's task base). deadline bounds everything (a coder's task deadline);
 * ready() is asked before Godot starts, and after a wait for a heavy-command slot. logs is a folder
 * the caller can read, where a script's longer output is kept whole. find and shoot are how Godot is
 * found and a served build is shot (findGodot, shootApp); startMs is how long a web build may take
 * to start. Resolves what the tool returns.
 */
export async function runGodot({ workspace, directory, args, context = {}, registry, machine, requester = "main", agent = context.agent ?? null, native = false, base, deadline = Infinity,
  ready = async () => {}, env = process.env, find = findGodot, shoot = shootApp, startMs = START_MS, logs }) {
  const root = await realpath(directory)
  const plan = await planGodot(root, args)
  if (plan.action === "scene") return { action: "scene", project: plan.shown, ...await summarizeScene(plan.project, plan.scene.res) }
  // Before Godot starts, so a wrong task id costs nothing.
  const owner = plan.action === "export" ? await shotTask(workspace, { sessionID: context.sessionID, directory, taskID: args.task_id }) : undefined
  const godot = await find({ env })
  if (!godot) throw new Error(notInstalled(requester))
  await ready()
  const scratch = await mkdtemp(path.join(tmpdir(), "nurel-godot-"))
  const job = { plan, root, godot, scratch, env, workspace, registry, machine, context, agent, native, owner, taskID: args.task_id, base, deadline, ready, logs, shoot, startMs,
    run: (argv, options = {}) => runInGodot({ godot, project: plan.project, argv, scratch, deadline: Math.min(deadline, Date.now() + plan.timeoutMs), signal: context.abort, env, machine, ...options }) }
  context.metadata?.({ title: `Godot: ${plan.action}${plan.script ? ` ${plan.script.shown}` : plan.scene ? ` ${plan.scene.res}` : plan.query ? ` ${plan.query}` : ""}` })
  const done = await RUNS[plan.action](job).finally(() => rm(scratch, { recursive: true, force: true }))
  return { godot: godot.label, action: plan.action, project: plan.shown, ...done }
}

const RUNS = { check: checkProject, script: runScript, export: exportBuild, audit: auditScene, test: runTests, docs: lookUp }

/**
 * The checked call: the action, the project folder (path, else the one project.godot under root),
 * the script (a .gd file inside root that extends SceneTree or MainLoop, or such source, kept as
 * inline), the scene (res://, else the project's main scene), args, frames and the time limit;
 * docs takes no project, only its query and kind. Refuses before Godot starts.
 */
export async function planGodot(root, args) {
  const refusal = godotArgsRefusal(args, { taskID: true })
  if (refusal) throw new Error(refusal)
  if (!ACTIONS.includes(args?.action)) throw new Error(`action is one of ${ACTIONS.join(", ")}`)
  const seconds = args.timeout_seconds ?? LIMITS.timeoutSeconds[args.action] ?? 60
  if (!Number.isSafeInteger(seconds) || seconds < 10 || seconds > 1800) throw new Error("timeout_seconds is 10-1800")
  if (args.action === "docs") {
    if (typeof args.query !== "string" || !args.query.trim() || args.query.length > 200) throw new Error("docs takes a query: a Godot class, a Class.member or a few words, up to 200 characters")
    if (args.kind !== undefined && !DOC_KINDS.includes(args.kind)) throw new Error(`kind is one of ${DOC_KINDS.join(", ")}`)
    return { action: "docs", query: args.query.trim(), kind: args.kind, timeoutMs: seconds * 1000 }
  }
  if (args.wait_ms !== undefined && (!Number.isSafeInteger(args.wait_ms) || args.wait_ms < 0 || args.wait_ms > 10000)) throw new Error("wait_ms is 0-10000 ms after the engine starts")
  // A bad key would otherwise cost an entire web build before the browser refuses it.
  if (args.action === "export" && args.actions !== undefined) checkActions(args.actions)
  const project = await requireProject(root, args.path)
  const extra = args.args ?? []
  if (!Array.isArray(extra) || extra.length > 32 || extra.some((item) => typeof item !== "string" || item.length > 1000 || item.includes("\0")))
    throw new Error("args are up to 32 strings of at most 1000 characters each")
  if (["audit", "test"].includes(args.action) && extra.some((item) => item.split("=")[0] === "--out")) throw new Error("--out is NurelCode's: workflow_godot reads the report there itself")
  const frames = args.frames ?? (args.action === "audit" ? 120 : 1)
  if (!Number.isSafeInteger(frames) || frames < 1 || frames > (args.action === "export" ? 8 : 3600)) throw new Error(args.action === "export" ? "frames is 1-8 screenshots for export" : "frames is 1-3600 physics frames for audit")
  if (args.probe !== undefined && (typeof args.probe !== "string" || !args.probe.trim())) throw new Error("probe is a JavaScript expression")
  const script = args.action === "script" ? await requireScript(root, project, args.script) : undefined
  const scene = ["scene", "audit"].includes(args.action) ? await requireScene(project, args.scene, args.action) : undefined
  return { action: args.action, project, shown: path.relative(root, project) || ".", script, scene, args: args.action === "audit" ? auditFlags(args, extra) : extra, frames, timeoutMs: seconds * 1000,
    view: { question: args.question, lens: args.lens, probe: args.probe, actions: args.actions, frames, ...Object.fromEntries(SHOT.filter((key) => args[key] !== undefined).map((key) => [key, args[key]])) } }
}

// Preserve scripts using the original --track/--play flags. An ignored or duplicate
// flag could turn a requested control replay into an ordinary idle physics check.
function auditFlags(args, extra) {
  const flags = new Set()
  for (let index = 0; index < extra.length; index++) {
    const item = extra[index]
    const flag = item.split("=")[0]
    if (flag === "--realtime") {
      if (item !== flag || flags.has(flag)) throw new Error("Give --realtime once without a value")
      flags.add(flag)
      continue
    }
    if (!["--scene", "--frames", "--markers", "--track", "--play", "--watch", "--at", "--front", "--radius", "--span", "--viewport"].includes(flag))
      throw new Error(`Unknown audit argument ${flag}. Use track and play for controls or args ["--markers","A,B"] for navigation.`)
    const value = item.includes("=") ? item.slice(flag.length + 1) : extra[++index]
    if (!value?.trim() || value.startsWith("--")) throw new Error(`${flag} needs a value`)
    if (flags.has(flag) || args[flag.slice(2)] !== undefined) throw new Error(`Give ${flag.slice(2)} only once, as a field or in args`)
    flags.add(flag)
  }
  const added = ["track", "play"].filter((key) => args[key] !== undefined).map((key) => {
    const value = args[key]
    if (typeof value !== "string" || !value.trim() || value.length > 1000 || value.includes("\0")) throw new Error(`${key} takes a nonempty string up to 1000 characters`)
    return `--${key}=${value}`
  })
  if ((flags.has("--realtime") || flags.has("--watch") || flags.has("--at") || flags.has("--front") || flags.has("--radius") || flags.has("--span")) && !flags.has("--track") && args.track === undefined)
    throw new Error("--realtime, --watch, --at, --front, --radius and --span require track")
  return [...extra, ...added]
}

// check: the import made fresh, then every script and scene (changed ones first, within the
// limits) loaded by check.gd in one Godot run, with each res:// path they load (references) asked of
// ResourceLoader in the same run, each Godot 3 idiom found by the lint, and the files the import
// made, which belong in a commit.
async function checkProject(job) {
  const imported = await ensureImport(job)
  const files = imported.files
  const changed = await changedFiles(job.plan.project, job.base)
  const pick = (extension, limit) => files.entries.filter((file) => file.name.endsWith(extension)).sort((a, b) => Number(changed.has(b.name)) - Number(changed.has(a.name))).slice(0, limit)
  const scripts = pick(".gd", LIMITS.scripts)
  const scenes = pick(".tscn", LIMITS.scenes)
  const listed = path.join(job.scratch, "check.txt")
  await writeFile(listed, [...scripts, ...scenes].map((file) => `res://${file.name}`).join("\n"))
  const sites = await references(job.plan.project, files)
  const paths = [...new Set(sites.map((site) => site.path))].slice(0, LIMITS.references)
  const asked = path.join(job.scratch, "references.txt")
  await writeFile(asked, paths.join("\n"))
  // A project of resources alone (a .tres and its ext_resource paths) is still asked about its references.
  const ran = scripts.length + scenes.length + paths.length ? await job.run(["--script", CHECK, "--", listed, asked]) : undefined
  const loadable = new Map([...clean(ran?.stderr).matchAll(/^NURELCODE_REF (ok|missing) (res:\/\/.+)$/gm)].map((match) => [match[2].trim(), match[1] === "ok"]))
  const names = new Set(files.entries.map((file) => file.name))
  // A path Godot did not answer (beyond the limit, or Godot stopped first) is unchecked, never loadable.
  const unchecked = new Set(sites.map((site) => site.path)).size - paths.filter((reference) => loadable.has(reference)).length
  const unloadable = sites.filter((site) => loadable.get(site.path) === false)
    .map((site) => ({ ...site, error: `${site.at}: ${site.path} cannot load: ${names.has(site.path.slice(6)) ? "the file is there but Godot has not imported it" : "there is no such file"}` }))
  const results = (ran ? checkResults(ran.stderr) : []).map((result) => {
    const missing = unloadable.filter((site) => site.file === result.file).map((site) => site.error)
    return missing.length ? { ...result, ok: false, errors: [...result.errors, ...missing] } : result
  })
  const lint = (await Promise.all([...scripts, ...scenes].filter((file) => !file.name.startsWith("addons/"))
    .map(async (file) => lintGodot3(await readFile(path.join(job.plan.project, file.name), "utf8").catch(() => ""), `res://${file.name}`)))).flat()
  // A reference from a file check did not load (beyond the limits) still fails it.
  const others = [...new Set(unloadable.map((site) => site.file))].filter((file) => !results.some((result) => result.file === file))
    .map((file) => ({ file, ok: false, errors: unloadable.filter((site) => site.file === file).map((site) => site.error) }))
  const failed = [...results, ...others].filter((result) => !result.ok || result.errors.length)
  const all = { scripts: files.entries.filter((file) => file.name.endsWith(".gd")).length, scenes: files.entries.filter((file) => file.name.endsWith(".tscn")).length }
  const unread = ran && !ran.passed ? runNote(ran, "check") : results.length < scripts.length + scenes.length && ran ? "Godot stopped before it loaded every file; read errors." : undefined
  return { import: imported.state === "failed" ? { failed: imported.note, errors: imported.errors } : imported.state,
    checked: { scripts: scripts.length, scenes: scenes.length, ...(all.scripts > scripts.length || all.scenes > scenes.length ? { of: all } : {}) }, ...(unread ? { incomplete: unread } : {}),
    ...(sites.length ? { references: { paths: loadable.size, unloadable: new Set(unloadable.map((site) => site.path)).size, ...(unchecked ? { unchecked } : {}) } } : {}),
    failed: failed.map((result) => result.file).slice(0, 30), errors: failed.flatMap((result) => result.errors).slice(0, 20),
    ...(lint.length ? { godot3: lint.slice(0, 20).map(idiomLine), use: GODOT3 } : {}),
    ...madeNote(imported.made), ...(imported.unimported.length ? { notImported: imported.unimported.slice(0, 20).map((name) => `res://${name}`) } : {}),
    note: [unread, ...await projectNotes(job.plan.project, imported.made),
      imported.unimported.length ? `Godot's import made no .import for ${imported.unimported.length} file${imported.unimported.length === 1 ? "" : "s"} (notImported), so nothing can load ${imported.unimported.length === 1 ? "it" : "them"}: fix or replace ${imported.unimported.length === 1 ? "it" : "them"} and check again.` : "",
      failed.length ? "Fix each file's first error first: Godot stops parsing a file at its first parse error." : "",
      failed.some((result) => result.errors.some((error) => UNKNOWN.test(error))) ? LOOK_UP : "",
      unloadable.length ? "A path that cannot load fails in the game too (\"No loader found\"): add the file or fix the path; a model, texture or sound loads only once imported, which check does, so a file that is there but not imported is one Godot could not import (notImported)." : "", !failed.length && !lint.length && !unread ? `No errors${imported.unimported.length ? `; ${imported.unimported.length} warning${imported.unimported.length === 1 ? "" : "s"} (notImported)` : ""}.` : ""].filter(Boolean).join(" ") }
}

// script: a SceneTree script run with its arguments; the files it added or changed are reported, each scene
// among them in a line, and a script error that leaves Godot idle ends the run early.
async function runScript(job) {
  const plan = job.plan
  const imported = await ensureImport(job)
  const file = plan.script.inline === undefined ? plan.script.file : path.join(job.scratch, "inline-script.gd")
  if (plan.script.inline !== undefined) await writeFile(file, plan.script.inline.endsWith("\n") ? plan.script.inline : `${plan.script.inline}\n`)
  const before = new Map(imported.files.entries.map((item) => [item.name, item.mtimeMs]))
  // A script in the project runs by its res:// path, so Godot's errors name it that way.
  const ran = await job.run(["--script", plan.script.shown.startsWith("res://") ? plan.script.shown : file, "--", ...plan.args], { watch: true })
  const found = parseErrors(ran.stderr, { inline: file })
  const after = await projectFiles(plan.project)
  const written = after.entries.filter((item) => before.get(item.name) !== item.mtimeMs && !/\.(?:uid|import)$/.test(item.name)).map((item) => item.name)
  const made = [...imported.made, ...madeFiles(imported.files, after)]
  const scenes = await Promise.all(written.filter((name) => /\.t(?:scn|res)$/.test(name)).slice(0, 4).map((name) => summarizeScene(plan.project, `res://${name}`)
    .then((summary) => sceneLine(summary), (error) => `res://${name}: ${error.message}`)))
  const source = plan.script.inline ?? await readFile(plan.script.file, "utf8").catch(() => "")
  const lint = found.errors.length ? lintGodot3(source, plan.script.shown) : []
  const stdout = tail(clean(ran.stdout))
  const log = job.logs && stdout.startsWith("…") ? await keepFile(job.logs, `${String(job.context.callID ?? `${Date.now()}-${process.pid}`).replace(/[^\w-]/g, "_")}.log`, `stdout:\n${ran.stdout}\n\nstderr:\n${ran.stderr}\n`) : undefined
  const ok = ran.passed && !ran.stalled && !ran.logFull && !found.errors.length && imported.state !== "failed"
  return { script: plan.script.shown, ok, ...(plan.args.length ? { args: plan.args } : {}), ...(imported.state === "failed" ? { import: imported.note } : {}), exitCode: ran.code,
    timedOut: ran.timedOut, ...(ran.stalled ? { stalled: true } : {}), seconds: Math.round(ran.elapsedMs / 100) / 10, stdout,
    ...(log ? { log: `The whole output is in ${path.relative(job.root, log)}.` } : {}), errors: found.errors.slice(0, 20), ...(found.warnings.length ? { warnings: found.warnings.slice(0, 5) } : {}),
    written: written.slice(0, 20).map((name) => `res://${name}`), ...(scenes.length ? { scenes } : {}), ...madeNote(made), ...(lint.length ? { godot3: lint.slice(0, 12).map(idiomLine), use: GODOT3 } : {}),
    note: ran.logFull ? runNote(ran, "script") : ran.stalled ? "A script error stopped the script and Godot then sat idle, so NurelCode stopped it: fix the error; a script stopped by an error never reaches quit()."
      : ran.timedOut ? `Godot was stopped at the ${plan.timeoutMs / 1000} s limit with its process group: a SceneTree script must end with quit(), or it runs forever.`
      : found.errors.some((error) => error.includes("Identifier not found:")) ? 'Check the missing identifier. For a project autoload in a SceneTree script use root.get_node("GameState") with its configured name.'
      : found.errors.length ? `The script hit errors: fix them and run it again.${found.errors.some((error) => UNKNOWN.test(error)) ? ` ${LOOK_UP}` : ""}` : runNote(ran, "script") ?? (ok ? "Done." : imported.note) }
}

// docs: the class reference of the Godot that runs (./docs.js), its index built once per version out
// of Godot's own dump in a scratch project and then answered from memory.
async function lookUp(job) {
  const { godotDocs } = await import("./docs.js")
  return godotDocs({ godot: job.godot, query: job.plan.query, kind: job.plan.kind, run: job.run, scratch: job.scratch, env: job.env,
    godot3: Object.fromEntries(Object.entries(CLASSES).map(([name, renamed]) => [name, renamed[0]])) })
}

// export: the project's debug web build (buildWeb), then a shot of it served from a free loopback
// port, recorded for the task like workflow_app_view's.
async function exportBuild(job) {
  const web = await buildWeb(job)
  const presetNote = web.preset.added ? "export_presets.cfg had no Web preset, so NurelCode added one (no threads); commit it with your work." : undefined
  const head = { preset: web.preset.name, ...(presetNote ? { presetNote } : {}), ...(web.imported.state === "failed" ? { import: { failed: web.imported.note, errors: web.imported.errors } } : {}), ...madeNote(web.made) }
  if (!web.built) return { ...head, ...web.failure }
  const root = await realpath(job.workspace)
  const shown = path.relative(root, path.join(web.folder, "index.html"))
  const shot = await shootBuild(job, web.folder, shown, web.loading).catch((error) => ({ shot: `No screenshot: ${error.message}`, ...(web.loading.length ? { errors: web.loading, note: LOAD_NOTE } : {}) }))
  // A server started inside a build (cd) keeps that folder even once the link moves on.
  const link = web.link && path.relative(root, web.link.path)
  const serve = !link ? undefined : web.link.error
    ? `${link} could not follow this build (${["EISDIR", "ENOTEMPTY", "EEXIST"].includes(web.link.error.code) ? "it is a folder, not NurelCode's link" : web.link.error.message}): remove ${link} and export again.`
    : `To let the user open the build in a browser, serve ${link} (it follows the newest build): python3 -m http.server PORT --bind 127.0.0.1 --directory ${link}, never cd into it. ${SECURE_NOTE}`
  return { ...head, build: shown, ...serve ? { serve } : {}, seconds: Math.round(web.ran.elapsedMs / 100) / 10, ...shot }
}

/**
 * A reviewer's look at the Godot project of a review checkout that has no serve command
 * (src/team-review-view.js): its debug web build as export builds it, into the checkout's own
 * .nurel/godot/web (the review puts its checkout back afterwards), served from a free loopback port
 * while look(url, args) takes the shot, given export's wait for the engine to start and page's
 * query. Resolves { project, shot } with what look resolved; a build that fails throws its errors.
 */
export async function lookAtGodotBuild({ directory, project, page = "/", args = {}, look, env = process.env, machine, deadline = Infinity, signal, find = findGodot, startMs = START_MS, strict = false }) {
  const root = await realpath(directory)
  const plan = await planGodot(root, { action: "export", path: project })
  const godot = await find({ env })
  if (!godot) throw new Error(`Godot is not installed for NurelCode, so the candidate's Godot project cannot be built for a screenshot. ${OWN_GODOT}`)
  const scratch = await mkdtemp(path.join(tmpdir(), "nurel-godot-"))
  const job = { plan, root, godot, scratch, env, workspace: root, machine, context: { abort: signal }, deadline, ready: async () => {},
    run: (argv) => runInGodot({ godot, project: plan.project, argv, scratch, deadline: Math.min(deadline, Date.now() + plan.timeoutMs), signal, env, machine }) }
  const web = await buildWeb(job).finally(() => rm(scratch, { recursive: true, force: true }))
  if (!web.built) throw new Error(`The candidate's Godot project ${plan.shown} did not build for the web with ${godot.label}: ${web.failure.errors.slice(0, 5).join("; ") || web.failure.output || "it printed nothing"}. ${web.failure.note} A candidate whose web build fails is a finding.`)
  if (strict && (web.imported.state === "failed" || web.loading.length))
    throw new Error(`Playthrough could not load the build. ${web.imported.note ?? web.loading.slice(0, 3).join(", ")}`)
  const server = await serveFolder(web.folder)
  try {
    const shot = await look(`${server.url}/index.html${new URL(page, server.url).search}`, { ...args, wait_ms: args.wait_ms ?? SETTLE_MS, ready: { expression: GODOT_STARTED, timeoutMs: startMs } })
    return { project: plan.shown, shot }
  } finally { await server.close() }
}

// The project's Web preset (one added when it has none), its import made fresh (an export does not
// import what is new), and its debug web build, published into the workspace's .nurel/godot/web
// (publishBuild): { preset, imported, made, ran, built, loading, folder, link }, loading the lines
// of resources the export could not load, with failure, what a failed build reports, once its
// folder is gone again.
async function buildWeb(job) {
  const plan = job.plan
  const preset = await ensurePreset(plan.project)
  const imported = await ensureImport(job)
  const builds = await godotFolder(job.workspace, "web")
  const held = await heavySlot(job)
  const before = await projectFiles(plan.project)
  // The build is written under a hidden name, which pruning leaves alone, holding when it began; its
  // folder is made once the export holds the project, and goes again when it fails.
  const done = await withProject(job, async () => {
    const writing = path.join(builds, `.building-${Date.now()}-${randomUUID().slice(0, 8)}`)
    await mkdir(writing)
    const ran = await job.run(["--export-debug", preset.name, path.join(writing, "index.html")]).catch(async (error) => {
      await rm(writing, { recursive: true, force: true })
      throw error
    })
    // Its files count as imported only after an import that worked.
    const after = await projectFiles(plan.project)
    if (ran.passed && imported.state !== "failed") await writeMarker(plan.project, job.godot, after)
    return { ran, writing, made: madeFiles(before, after) }
  }).finally(() => held?.release().catch(() => undefined))
  const made = [...imported.made, ...done.made]
  const ran = done.ran
  const built = ran.passed && await access(path.join(done.writing, "index.pck")).then(() => true, () => false)
  const output = `${ran.stdout}\n${ran.stderr}`
  const loading = loadFailures(output.split("\n"))
  if (built) return { preset, imported, made, ran, built, loading, ...await publishBuild(job, builds, done.writing) }
  await rm(done.writing, { recursive: true, force: true })
  return { preset, imported, made, ran, built, loading, failure: { exitCode: ran.code, timedOut: ran.timedOut, errors: parseErrors(output).errors.slice(0, 20), output: tail(clean(output), 800), note: exportNote(ran, output, job.godot) } }
}

// A whole build, published under the lock every export into the workspace's .nurel/godot/web takes
// (each project's, main's and its coders'): named web-<now>-<id> as it is whole, the project's link
// (linkName) repointed to it, and older builds pruned. The link is made beside and renamed over, so
// it never goes missing, and a static server started on it serves each new build (it resolves its
// folder for every request). A link that cannot follow is reported, never failing the export:
// { folder, link: { path, error } }, link only for a project that has one.
async function publishBuild(job, builds, writing) {
  const locks = await godotFolder(job.workspace, "locks")
  return withLock(path.join(locks, "web.lock"), async () => {
    const folder = path.join(builds, `web-${Date.now()}-${randomUUID().slice(0, 8)}`)
    await rename(writing, folder)
    const name = linkName(await realpath(job.workspace), job.plan.project)
    const temp = path.join(builds, `.link-${randomUUID().slice(0, 8)}`)
    const error = name && await symlink(path.basename(folder), temp).then(() => rename(temp, path.join(builds, name))).then(() => undefined, (failed) => rm(temp, { force: true }).then(() => failed))
    await pruneBuilds(builds, path.basename(folder))
    return { folder, ...name ? { link: { path: path.join(builds, name), error } } : {} }
  }, { timeoutMs: 60000, operation: "godot export" })
}

// The link that follows a project's newest build: current for the workspace's own project,
// current-<folder> for one in a folder of it. A folder that name does not spell exactly (a nested
// one, other punctuation, capitals, which a case-insensitive disk would merge) adds a hash of its
// path after a dot, which no exact name has, so each project keeps a link of its own. A task's
// checkout (in .nurel) has none, so a coder's build never moves what the user serves.
function linkName(workspace, project) {
  const where = path.relative(workspace, project)
  if (!where) return "current"
  if (where.startsWith("..") || path.isAbsolute(where) || where.split(path.sep)[0] === ".nurel") return undefined
  const plain = where.replace(/[^A-Za-z0-9_-]+/g, "-").toLowerCase()
  return plain === where ? `current-${plain}` : `current-${plain}.${createHash("sha256").update(where).digest("hex").slice(0, 8)}`
}

// Browsers start a Godot web build only in a secure context: https, or localhost. Its network
// address over http fails with "Secure Context" missing, so another machine reaches it at localhost.
const SECURE_NOTE = "On another machine it opens at localhost only, never at this machine's network address (browsers start Godot web builds only in a secure context, https or localhost): o in /services opens it on the user's Mac through NurelCode's companion; else tell the user to run ssh -L PORT:localhost:PORT to this machine and open http://localhost:PORT."

// audit: audit.gd steps the scene's physics headless and reports each body; the report is read
// against its contract and compacted to the problems it found.
async function auditScene(job) {
  const plan = job.plan
  await access(AUDIT).catch(() => { throw new Error("This NurelCode has no Godot audit script yet (src/plugins/godot/audit.gd); use check, export and test meanwhile") })
  const imported = await ensureImport(job)
  if (imported.state === "failed") return { error: imported.note, errors: imported.errors, note: "Fix the failed import and rerun. No verification ran." }
  return { ...await measureScene(job, plan), ...madeNote(imported.made) }
}

async function measureScene(job, plan, options = {}) {
  const out = path.join(options.scratch ?? job.scratch, "report.json")
  // Skip wall-clock waits only for replays. The scene still controls its physics rate and time scale.
  const fast = plan.args.some((item) => item.split("=")[0] === "--track") && !plan.args.includes("--realtime")
  const ran = await job.run([...(fast ? ["--fixed-fps", "120"] : []), "--script", AUDIT, "--", ...defaults(plan.args, [["--scene", plan.scene.res], ["--frames", String(plan.frames)]]), "--out", out, ...plan.args], options)
  const report = await readFile(out, "utf8").then(parseAuditReport, (error) => ({ error: error.code === "ENOENT" ? "audit.gd wrote no report" : error.message }))
  if (report.error) return { scene: plan.scene.res, error: report.error,
    errors: parseErrors(ran.stderr).errors.filter((line) => !report.error.includes(line.replace(/^\S+: /, ""))).slice(0, 12), note: runNote(ran, "audit") ?? "Fix the error and audit again." }
  if (report.trace) report.trace.clock = fast ? "fixed 120 fps" : "realtime"
  const failure = runNote(ran, "audit")
  return { ...compactAudit(report),
    ...(failure ? { error: failure, note: "Godot stopped abnormally. Treat these measurements as incomplete and rerun after fixing the error." } : {}) }
}

// test: runner.gd runs the project's test scripts; its results are read against their contract and
// compacted to the counts and the tests that did not pass.
async function runTests(job) {
  // Freeze expectations before any project test runs. Only a full run
  // launches the exported game, after releasing the script runner's slot.
  const question = job.plan.view.question
  const focused = job.plan.args.some((item) => item.split("=")[0] === "--replay")
  const filtered = job.plan.args.some((item) => ["--filter", "--dir"].includes(item.split("=")[0]))
  if (question !== undefined && (focused || filtered)) throw new Error("A visual question needs the full test without a filter")
  if (filtered) return runSuite(job)
  const { readJourney, playJourney } = await import("../../play-journey.js")
  const plan = await readJourney(job.plan.project)
  if (focused) return runSuite({ ...job, journey: plan })
  if (!plan && question !== undefined) throw new Error("A visual question on test requires test/journey.json")
  if (!plan) return runSuite(job)
  const owner = await shotTask(job.workspace, { sessionID: job.context.sessionID, directory: job.root, taskID: job.taskID })
  const deadline = Math.min(job.deadline, Date.now() + job.plan.timeoutMs)
  const suite = await runSuite({ ...job, deadline, journey: plan })
  if (suite.error || suite.failed || suite.errored || suite.incomplete) return { ...suite, skipped: "Journey and visual review deferred until the simulation and scripts pass." }
  const { renderTargets, compareRender } = await import("./render-check.js")
  const targets = renderTargets(suite.replays, plan)
  const inspect = targets.length || question ? (run) => compareRender({ run, targets, project: job.plan.project, workspace: job.workspace,
    registry: job.registry, question, env: job.env, deadline, signal: job.context.abort }) : undefined
  await job.ready()
  const journey = await playJourney({ directory: job.plan.project, workspace: job.workspace, plan, inspect, machine: job.machine, env: job.env, deadline,
    signal: job.context.abort, context: { ...owner, project: job.plan.shown, agent: job.agent, session: job.context.sessionID ?? null,
      message: job.context.messageID ?? null, call: job.context.callID ?? null } })
  return { ...suite, journey, total: suite.total + 1, passed: suite.passed + Number(journey.passed), failed: Number(!journey.passed),
    failures: journey.passed ? [] : [`${journey.summary} (${journey.cite})`],
    note: journey.critique?.status === "defect" ? "Visual finding. Inspect cited frames, repair confirmed defects and rerun the unchanged checks."
      : journey.critique && journey.critique.status !== "clear" ? "Visual quality unverified. Inspect the captured frames." : journey.summary }
}

async function runSuite(job) {
  const plan = job.plan
  await access(RUNNER).catch(() => { throw new Error("This NurelCode has no Godot test runner yet (src/plugins/godot/runner.gd); use check, script and export meanwhile") })
  const focused = plan.args.some((item) => item.split("=")[0] === "--replay")
  const repeat = plan.args.length === 4 && plan.args[2] === "--repeat" && /^[1-8]$/.test(plan.args[3]) ? Number(plan.args[3]) : 0
  if (focused ? plan.args[0] !== "--replay" || !plan.args[1]?.trim() || plan.args.length !== 2 && !repeat
    : plan.args.some((item) => item.split("=")[0] === "--repeat"))
    throw new Error('For a diagnostic use args ["--replay","exact case name"] alone or append "--repeat","1" through "8". Omit args for the full test gate.')
  const tests = plan.args.some((item) => item.split("=")[0] === "--dir") || await access(path.join(plan.project, "test")).then(() => true, () => false)
  if (!tests && !focused) return { total: 0, note: NO_TESTS }
  const { replayPlans, assessReplay, replayResult } = await import("./replays.js")
  const selected = !focused && plan.args.some((item) => ["--filter", "--dir"].includes(item.split("=")[0]))
  const manifest = selected ? [] : await replayPlans(plan.project)
  if (!focused && manifest.some((item) => item.phases.some((phase) => phase.expect.render)) && !job.journey)
    throw new Error("A render expectation requires test/journey.json. Link each render step to a real input checkpoint.")
  const cases = focused ? manifest.filter((item) => item.name === plan.args[1]) : manifest
  if (focused && !cases.length) throw new Error(`No matching replay in test/replays.json. Available cases: ${manifest.map((item) => item.name).join(", ") || "none"}`)
  // A uid:// main scene may require looking through thousands of scene headers.
  const main = cases.some((item) => item.args.scene === undefined) ? await mainScene(plan.project) : undefined
  // Keep the existing manifest size and wall-time bounds. Limit concurrent
  // path checks instead of limiting how many scenarios the project can keep.
  const plans = []
  for (let offset = 0; offset < cases.length; offset += 8) {
    job.context.abort?.throwIfAborted()
    plans.push(...await Promise.all(cases.slice(offset, offset + 8).map((item) =>
      planGodot(job.root, { ...item.args, scene: item.args.scene ?? main, path: plan.shown,
        args: job.journey ? [...item.args.args, "--viewport", `${job.journey.width}x${job.journey.height}`] : item.args.args }))))
  }
  const imported = await ensureImport(job)
  if (imported.state === "failed") return { error: imported.note, errors: imported.errors, note: "Fix the failed import and rerun. No verification ran." }
  const held = await heavySlot(job)
  try {
    const start = Date.now()
    const deadline = Math.min(job.deadline, start + plan.timeoutMs)
    // Only skip discovery when the manifest is the sole entry. A directory,
    // symlink or runner option leaves discovery and validation to Godot.
    const replayOnly = focused || cases.length && !plan.args.length && (await readdir(path.join(plan.project, "test"))).every((file) => file === "replays.json" || file === "journey.json" && job.journey)
    const suite = replayOnly ? { total: 0, passed: 0, failed: 0, errored: 0, failures: [], ...madeNote(imported.made) }
      : await scriptTests(job, imported, deadline)
    if (!cases.length || suite.error || suite.incomplete) return suite
    const replays = []
    const visualWarnings = new Set()
    const models = imported.files.entries.some((entry) => /\.(glb|gltf|blend)$/i.test(entry.name))
    for (const [index, item] of cases.entries()) {
      const attempts = []
      for (let run = 0; run < (repeat || item.runs); run++) {
        job.context.abort?.throwIfAborted()
        if (Date.now() >= deadline) return { ...suite, replays, incomplete: "Godot test deadline reached", note: `Completed ${replays.length} of ${cases.length} cases. Resume diagnosis with args ${JSON.stringify(["--replay", item.name])}. Keep all cases for the full run.` }
        // Separate reports and user:// saves prevent one case from satisfying another.
        const scratch = await mkdtemp(path.join(job.scratch, "replay-"))
        const report = await measureScene(job, plans[index], { scratch, deadline })
        const result = assessReplay(item, report)
        if (report.error?.startsWith("--track needs a Node3D or Node2D"))
          result.failures[0] += ` Loaded ${plans[index].scene.res}. Set scene on each gameplay case if the project starts in a menu. Test UI controls and scene transitions with a script or web export.`
        attempts.push({ frames: report.frames, ...result })
        // Reuse the physics pass. Model presence in some other scene or sibling
        // is not evidence that the tracked actor actually uses the intended art.
        const samples = report.trace?.samples ?? []
        for (const [i, sample] of samples.entries()) {
          if (sample.directionWarning && !item.phases[i - 1]?.expect.direction) visualWarnings.add(sample.directionWarning)
          if (sample.facingWarning && !item.phases[i - 1]?.expect.facing) visualWarnings.add(sample.facingWarning)
        }
        const blocked = samples.find((sample) => sample.bounds?.sight?.blocked >= 2)
        if (blocked) visualWarnings.add(`${item.args.track} may be hidden behind ${blocked.bounds.sight.blockers.join(", ")}. Verify the gameplay camera in the web export.`)
        if (models && samples.length && samples.every(({ bounds }) => bounds?.meshes && bounds.primitives === bounds.meshes && !bounds.models?.length && !bounds.incomplete))
          visualWarnings.add(`${item.args.track} shows only primitives despite imported models in the project. Check for a placeholder in the running scene.`)
        const warning = models && defaultMaterials(report)
        if (warning) visualWarnings.add(warning)
      }
      replays.push(replayResult(item.name, attempts))
    }
    const failed = replays.filter((item) => !item.passed)
    return { ...suite, ...(focused ? { diagnosticOnly: true } : {}), ...(visualWarnings.size ? { visualWarnings: [...visualWarnings].slice(0, 6) } : {}), total: suite.total + replays.length, passed: suite.passed + replays.length - failed.length,
      failed: suite.failed + failed.length, replays, seconds: Math.round((Date.now() - start) / 100) / 10,
      failures: [...failed.map((item) => `test/replays.json ${item.name}: ${item.failures[0]}`), ...suite.failures].slice(0, 20),
      note: focused ? "One diagnostic replay only. Run test without args before submission."
        : failed.length ? `Fix the first divergent phase. Retry it with test args ${JSON.stringify(["--replay", failed[0].name])}, then run the full suite.`
        : suite.failed || suite.errored ? suite.note : "All declared tests and replay expectations passed." }
  } finally { await held?.release().catch(() => undefined) }
}

async function scriptTests(job, imported, deadline) {
  const plan = job.plan
  const out = path.join(job.scratch, "results.json")
  const ran = await job.run(["--script", RUNNER, "--", ...defaults(plan.args, [["--dir", "res://test"]]), "--out", out, ...plan.args], { deadline })
  const results = await readFile(out, "utf8").then(parseTestResults, (error) => ({ error: error.code === "ENOENT" ? "runner.gd wrote no results" : error.message }))
  // runner.gd marks each script it loads and each test it starts ("running PATH NAME"), so the last
  // mark may be followed by that test's hooks or the run's cleanup; output cut at its limit may lack it.
  const ended = runNote(ran, "test", ran.truncated ? undefined : [...clean(ran.stderr).matchAll(/^NURELCODE_AT (.+)$/gm)].at(-1)?.[1].replace(" ", ": "))
  if (results.error) return { error: results.error, errors: parseErrors(ran.stderr).errors.slice(0, 12), note: ended ?? "Fix the error and test again." }
  const failing = results.tests.filter((item) => item.status !== "pass")
  // A run stopped by a timeout or cut by the runner's limits lists what it never reached (notRun, up
  // to 200, the rest counted in truncated.notRunUnlisted): such a run is never a passing suite.
  const unrun = Array.isArray(results.notRun) ? results.notRun : []
  const missed = unrun.length + (results.truncated?.notRunUnlisted ?? 0)
  const partial = results.incomplete || missed > 0 || results.truncated
  const reasons = [...new Set(unrun.map((item) => item.reason).filter(Boolean))].slice(0, 2)
  // notRun lists hooks (after_each, after_all) and whole scripts ("(script)") as well as tests; a run
  // that left scripts uninspected (truncated.maxFound) may list none.
  const scripts = unrun.filter((item) => item.name === "(script)").length
  const hooks = unrun.filter((item) => !String(item.name).startsWith("test_") && item.name !== "(script)").length
  const counted = [`${missed - hooks - scripts} test${missed - hooks - scripts === 1 ? "" : "s"}`, hooks && `${hooks} hook${hooks === 1 ? "" : "s"}`, scripts && `${scripts} script${scripts === 1 ? "" : "s"}`].filter(Boolean)
  const unscanned = results.truncated?.maxFound ? `the runner inspected only the first ${results.truncated.maxFound} test scripts and folders, so others were never looked at` : undefined
  const incomplete = partial && !missed ? unscanned ?? (results.error ? `the run stopped: ${results.error}` : "the runner did not cover every test")
    : partial ? `${counted[0]}${counted.length > 1 ? ` (and ${counted.slice(1).join(" and ")})` : ""} not run${unrun.length ? ` (${unrun.slice(0, 5).map((item) => `${item.script} ${item.name}`).join(", ")}${missed > 5 ? ", …" : ""})` : ""}${reasons.length ? ` because ${reasons.join("; ")}` : results.error ? ` because ${results.error}` : ""}${unscanned ? `; ${unscanned}` : ""}` : undefined
  // Results written before Godot ended abnormally (a crash or a time limit at shutdown) never make a
  // pass: the run is an error, its counts kept as what runner.gd reported first.
  return { ...(ended ? { error: ended } : {}), total: results.total, passed: results.passed, failed: results.failed, errored: results.errors, seconds: Math.round(ran.elapsedMs / 100) / 10, ...madeNote(imported.made),
    ...(incomplete ? { incomplete } : {}),
    failures: failing.slice(0, 20).map((item) => `${item.script}${item.line ? `:${item.line}` : ""} ${item.name}: ${item.status}${item.message ? `: ${String(item.message).slice(0, 300)}` : ""} (${Math.round(item.ms ?? 0)} ms)`),
    note: ended ? `runner.gd wrote these counts before Godot ended abnormally (error), so this run is no pass: fix what ended it${failing.length ? " and the failing tests" : ""}, then test again.`
      : failing.length ? `Fix the failing tests (or the code they check) and test again${partial ? "; verification is incomplete too" : ""}.`
      : partial ? `The ${results.total} test${results.total === 1 ? "" : "s"} that ran passed; verification is incomplete: ${incomplete}. Fix what stopped the run (or split the tests) and test again.`
      : results.total === 0 ? NO_TESTS : "All tests pass." }
}

/** The audit report audit.gd writes, checked against its contract; one that does not read as one is { error }. */
export function parseAuditReport(text) {
  const report = JSON.parse(text)
  if (typeof report?.error === "string" && report.error) return { error: report.error }
  const whole = typeof report?.scene === "string" && Number.isSafeInteger(report.frames) && ["2d", "3d"].includes(report.dimension) && ["m", "px"].includes(report.units)
    && Array.isArray(report.bodies) && report.bodies.every((body) => typeof body?.path === "string" && typeof body.type === "string")
    && Array.isArray(report.overlaps) && report.overlaps.every((pair) => typeof pair?.a === "string" && typeof pair.b === "string")
    && (report.navigation === undefined || Array.isArray(report.navigation) && report.navigation.every((item) => typeof item?.reachable === "boolean"))
    && (report.meshSources === undefined || report.dimension === "3d" && Number.isSafeInteger(report.meshSources?.inTree)
      && Number.isSafeInteger(report.meshSources.primitives) && report.meshSources.primitives >= 0 && report.meshSources.primitives <= report.meshSources.inTree
      && typeof report.meshSources.incomplete === "boolean" && Array.isArray(report.meshSources.models)
      && report.meshSources.models.length <= 12 && report.meshSources.models.every((item) => typeof item === "string" && item.length <= 240))
    && (report.materials === undefined || report.meshSources?.inTree > 0 && typeof report.materials?.incomplete === "boolean"
      && report.materials.surfaces <= 512 && Object.keys(report.materials).length === 6
      && ["surfaces", "unassigned", "albedoMaps", "normalMaps", "shaders"].every((key) => Number.isSafeInteger(report.materials[key])
        && report.materials[key] >= 0 && report.materials[key] <= report.materials.surfaces))
    && (report.trace === undefined || typeof report.trace?.path === "string" && Array.isArray(report.trace.samples)
      && report.trace.samples.length <= 18 && report.trace.samples[0]?.frame === 0 && report.trace.samples.at(-1)?.frame === report.frames
      && report.trace.samples.every((sample, index, all) => Number.isSafeInteger(sample?.frame)
        && (sample.direction === undefined || ["left", "right", "up", "down", "diagonal"].includes(sample.direction))
        && (sample.facing === undefined || ["along", "opposite", "sideways", "oblique"].includes(sample.facing)
          && Number.isFinite(sample.alignment) && Math.abs(sample.alignment) <= 1)
        && [sample.directionWarning, sample.facingWarning].every((warning) => warning === undefined || typeof warning === "string")
        && (sample.bounds?.models === undefined || Array.isArray(sample.bounds.models) && sample.bounds.models.length <= 12
          && sample.bounds.models.every((name) => typeof name === "string" && name.length <= 240))
        && (sample.bounds?.sight === undefined || sample.bounds.sight?.rays === 3 && Number.isInteger(sample.bounds.sight.blocked)
          && sample.bounds.sight.blocked >= 0 && sample.bounds.sight.blocked <= 3 && Array.isArray(sample.bounds.sight.blockers)
          && sample.bounds.sight.blockers.length <= sample.bounds.sight.blocked && sample.bounds.sight.blockers.every((name) => typeof name === "string"))
        && (!index || sample.frame > all[index - 1].frame) && Array.isArray(sample.held)
        && (sample.missing === true || Array.isArray(sample.position) && sample.position.every(Number.isFinite))))
    && Array.isArray(report.warnings)
  return whole ? report : { error: "audit.gd's report is incomplete" }
}

/**
 * The results runner.gd writes, checked against their contract; ones that do not read as such are
 * { error }. A status other than pass, fail, error and timeout (a test the run never reached) reads
 * as one that did not pass.
 */
export function parseTestResults(text) {
  const results = JSON.parse(text)
  if (typeof results?.error === "string" && results.error) return { error: results.error }
  const count = (value) => Number.isSafeInteger(value) && value >= 0
  const whole = ["total", "passed", "failed", "errors"].every((key) => count(results?.[key])) && Array.isArray(results.tests)
    && results.tests.every((item) => typeof item?.script === "string" && typeof item.name === "string" && ["pass", "fail", "timeout", "error"].includes(item.status))
    && results.total === results.tests.length && results.total === results.passed + results.failed + results.errors
    && results.passed === results.tests.filter((item) => item.status === "pass").length
    && results.errors === results.tests.filter((item) => item.status === "error").length
  return whole ? results : { error: "runner.gd's results are incomplete" }
}

function defaultMaterials(report) {
  const sample = report.materials
  if (sample?.surfaces && !sample.incomplete && sample.unassigned === sample.surfaces)
    return `${report.scene} uses default materials on all ${sample.surfaces} mesh surfaces visible in the tree. Check for placeholders or lost materials in the gameplay view.`
}

// An audit report as the tool returns it: what was checked, the floor, one line per body with a
// problem, each overlap of unrelated bodies (a parent and its child often overlap on purpose) and
// each route navigation does not connect.
function compactAudit(report) {
  const unit = report.units
  const amount = (value) => Number(value).toFixed(2)
  // A player still under input has had no chance to settle. The trace shows that motion.
  const driven = report.trace?.samples.at(-1).held.length ? report.trace.path : undefined
  const flags = (body) => [body.fellThrough ? "fell through the floor" : body.belowFloor ? `ends ${typeof body.belowFloor === "number" ? `${amount(body.belowFloor)} ${unit} ` : ""}below the floor` : "",
    body.noCollisionShape ? "has no collision shape, so nothing collides with it" : "",
    body.nonUniformScale ? `has a non-uniform scale${Array.isArray(body.nonUniformScale) ? ` ${place(body.nonUniformScale)}` : ""}, which physics shapes do not support` : "",
    body.stillMoving && body.path !== driven ? `is still moving after ${report.frames} frames` : ""].filter(Boolean)
  const problems = report.bodies.filter((body) => flags(body).length).map((body) => `${body.path} (${body.type}) ${flags(body).join("; ")}: ${place(body.start)} → ${place(body.end)} ${unit}`)
  const overlaps = report.overlaps.filter((pair) => !pair.related)
  // gap: how far the route stops short of the goal (or the start, with no route); gapFrom: how far an
  // off-mesh start lies from the navigation mesh.
  const routes = (report.navigation ?? []).filter((item) => !item.reachable)
    .map((item) => `${point(item.from)} → ${point(item.to)}: ${item.error ?? [`unreachable${Number.isFinite(item.gap) ? `, the route ends ${amount(item.gap)} ${unit} short of ${point(item.to)}` : ""}`,
      ...Number.isFinite(item.gapFrom) ? [`off-mesh start, ${amount(item.gapFrom)} ${unit} from the mesh`] : []].join("; ")}`)
  // What the audit's budgets left unchecked: bodies and pairs skipped, and overlaps whose colliders it
  // could not all enumerate (unverified), which it gives no depth.
  const unsettled = overlaps.filter((pair) => pair.unverified).map((pair) => `${pair.a} × ${pair.b}`)
  const skipped = [report.checked?.skippedBodies && `${report.checked.skippedBodies} bodies`, report.checked?.skippedPairs && `${report.checked.skippedPairs} body pairs`,
    unsettled.length && `the overlaps of ${unsettled.slice(0, 4).join(", ")}${unsettled.length > 4 ? " and more" : ""}`].filter(Boolean)
  const framing = report.trace?.samples.flatMap((sample) => [
    sample.cameraMiss, sample.bounds && { frame: sample.frame, framing: sample.bounds.framing },
    sample.bounds?.sight?.blocked >= 2 && { frame: sample.frame, framing: `possible obstruction by ${sample.bounds.sight.blockers.join(", ")}` },
  ]).filter((check) => check && check.framing !== "inside frame").map((check) => `frame ${check.frame}: ${check.framing}`)
  const warnings = [...report.warnings, defaultMaterials(report)].filter(Boolean)
  const partial = skipped.length || report.checked?.incomplete || report.truncated || report.incomplete
  return { scene: report.scene, frames: report.frames, dimension: report.dimension, units: unit, bodies: report.checked?.bodies ?? report.bodies.length,
    ...(report.meshSources ? { meshSources: report.meshSources } : {}),
    ...(report.materials ? { materials: report.materials } : {}),
    ...(framing?.length ? { camera: `Check the tracked subject in the web export (${framing.join(", ")}). Adjust camera aim, distance or follow if unintended.` } : {}),
    ...(report.floor !== undefined ? { floor: report.floor ? `${report.dimension === "3d" ? "y" : "y (down)"} = ${amount(report.floor.level)} from ${report.floor.from}` : "none found" } : {}),
    problems: problems.slice(0, 20), overlaps: overlaps.slice(0, 12).map((pair) => pair.unverified ? `${pair.a} × ${pair.b} touching, depth not verified (enumeration cut short)`
      : `${pair.a} × ${pair.b}${Number.isFinite(pair.depth) ? ` by ${pair.depth.toFixed(3)} ${unit}` : Number.isFinite(pair.depthAtLeast) ? ` by at least ${pair.depthAtLeast.toFixed(3)} ${unit}` : ""}`),
    ...(report.navigation ? { navigation: routes.length ? routes.slice(0, 8) : `all ${report.navigation.length} routes connect` } : {}),
    ...(warnings.length ? { warnings: warnings.slice(0, 10).map(String) } : {}),
    ...(partial ? { incomplete: `The audit covered only part of the scene${skipped.length ? ` (${skipped.join("; ")} not fully checked)` : ""}: its lists may miss problems.` } : {}),
    ...(report.trace ? { trace: report.trace } : {}),
    ...(report.scriptErrors?.length ? { scriptErrors: report.scriptErrors } : {}),
    note: problems.length || overlaps.length || routes.length ? "Fix what the audit found and audit again; export with lens physical shows it too."
      : partial ? `No physics problems in what was checked; not fully checked: ${skipped.join("; ") || "part of the scene"}.`
        : !report.bodies.length ? "No physics bodies to check. Collisions are unverified."
          : framing?.length ? "Camera coverage needs review. Inspect the reported frames before claiming the player stays visible."
          : report.warnings.length ? "Review the warnings before relying on the physics results." : "No physics problems found." }
}

// The flags a contract script gets unless args already give them (--flag value or --flag=value).
function defaults(given, pairs) {
  return pairs.filter(([flag]) => !given.some((item) => item.split("=")[0] === flag)).flat()
}

/**
 * What the reviewer of `review` reads about its task's Godot web builds: the newest few shots, each
 * with its project, what the vision model saw and the console errors. Undefined when the task has none.
 */
export async function reviewGodot(workspace, review) {
  if (!review?.taskID) return
  const shots = (await listShots(workspace)).filter((shot) => shot.source === "godot" && shot.task?.id === review.taskID).slice(0, 4)
  if (!shots.length) return
  const lines = shots.map((shot) => {
    if (shot.diagnostic) return `- screens: ${shot.id}, the web build of ${shot.project ?? "the project"} exported ${new Date(shot.at).toISOString()}: diagnostic only, the game never ran (${shot.engine ?? shot.warning ?? "its engine did not start"}). Its frames show the loading page, so the game is unassessed: do not judge the game from them, and treat its start as a finding.`
    const errors = pageErrors(shot.consoleErrors, shot.pageErrors).errors
    const seen = String(shot.description ?? "").slice(0, 1200)
    return `- screens: ${shot.id}, the web build of ${shot.project ?? "the project"} exported ${new Date(shot.at).toISOString()}${shot.question ? `, asked "${String(shot.question).slice(0, 200)}"` : ""}.`
      + `${seen ? ` Seen: ${seen}` : ""}${errors.length ? ` Console errors: ${errors.slice(0, 3).join("; ")}` : " No console errors."}`
  })
  return ["Web build shots of this task's Godot project (workflow_godot export), the newest first, which the user sees under this task in /screens. Judge the game against the task from them and its code; cite a shot a finding rests on as screens: <id>.",
    ...lines].join("\n")
}

/**
 * Godot's errors and warnings in output (stderr, a log, a page's console lines), each as one line
 * "res://file.gd:12: message": the location is the one the message names, else the script frame
 * Godot names, else fallback. Load failures that only repeat an error already named are dropped, and
 * inline (the scratch copy of an inline script) is shown as "inline script".
 */
export function parseErrors(output, { fallback, inline } = {}) {
  const blocks = clean(output).split("\n").reduce((all, line) => {
    const head = /^(?:USER )?(?:SCRIPT )?(ERROR|WARNING): (.*)$/.exec(line.trim())
    if (head) all.push({ kind: head[1], message: head[2].trim(), places: [] })
    const place = !head && all.length && /^\s+(?:at:|\[\d+\])\s.*\(((?:res:\/\/|\/)[^()]*?):(\d+)\)\s*$/.exec(line)
    if (place) all.at(-1).places.push(`${place[1]}:${place[2]}`)
    return all
  }, [])
  const shown = (place) => inline && place.startsWith(`${inline}:`) ? `inline script${place.slice(inline.length)}` : place
  const repeat = (block) => /^(?:Failed loading resource|Error loading resource|Failed to load script ".*" with error "Parse error")/.test(block.message)
  // A load failure only repeats an error when another names its cause; alone it is the error.
  const kept = blocks.some((block) => block.kind === "ERROR" && !repeat(block)) ? blocks.filter((block) => !repeat(block)) : blocks
  const lines = kept.map((block) => {
    const named = /^((?:res:\/\/|\/)[^\s:]+):(\d+) - (.*)$/.exec(block.message)
    const place = named ? `${named[1]}:${named[2]}` : block.places.find((item) => !item.startsWith(HERE) && /\.(?:gd|tscn|tres|cs)(?::\d+)$/.test(item)) ?? fallback
    return { kind: block.kind, text: `${place ? `${shown(place)}: ` : ""}${named ? named[3] : block.message}` }
  })
  const unique = (kind) => [...new Set(lines.filter((line) => line.kind === kind).map((line) => line.text))]
  return { errors: unique("ERROR"), warnings: unique("WARNING") }
}

/**
 * A web build's errors as lines: Godot's own as parseErrors reads them from the console, then any
 * other console error and each uncaught exception (a wasm trap, a missing WebGL 2) by its first line.
 */
export function pageErrors(consoleErrors = [], exceptions = []) {
  const godot = parseErrors(consoleErrors.join("\n"))
  const other = consoleErrors.filter((line) => !/^\s/.test(line) && !/^(?:USER )?(?:SCRIPT )?(?:ERROR|WARNING): /.test(line.trim()))
  return { errors: [...new Set([...godot.errors, ...other, ...exceptions].map((line) => String(line).split("\n")[0].slice(0, 300)))], warnings: godot.warnings }
}

/**
 * The res:// paths a project's scripts and resources load, each with where: a load(), preload() or
 * ResourceLoader.load() call in a .gd file's code (not its comments or strings) whose first argument
 * is a string literal, and each ext_resource path of a .tscn or .tres (a binary .res is not read),
 * outside addons/: [{ path, file (res://), at (res://file:line) }].
 */
async function references(project, files) {
  const read = files.entries.filter((file) => /\.(?:gd|tscn|tres)$/.test(file.name) && !file.name.startsWith("addons/")).slice(0, LIMITS.scripts + LIMITS.scenes)
  return (await Promise.all(read.map(async (file) => {
    const text = await readFile(path.join(project, file.name), "utf8").catch(() => "")
    const site = (reference, index) => ({ path: reference, file: `res://${file.name}`, at: `res://${file.name}:${text.slice(0, index).split("\n").length}` })
    if (!file.name.endsWith(".gd")) return [...text.matchAll(/^\[ext_resource\b[^\]\n]*?\bpath="(res:\/\/[^"\n]+)"/gm)].map((match) => site(match[1], match.index))
    // The call is found in the masked code and its literal read from the source at the same offsets.
    return [...gdscriptCode(text).matchAll(/\b(?:preload|load|ResourceLoader\.load)\(\s*("[^"\n]*"|'[^'\n]*')\s*[,)]/dg)]
      .map((match) => ({ reference: text.slice(match.indices[1][0] + 1, match.indices[1][1] - 1), index: match.index }))
      .filter((found) => /^res:\/\/[^"'\\\n]+$/.test(found.reference)).map((found) => site(found.reference, found.index))
  }))).flat()
}

// A GDScript source with each comment blanked and each string's contents replaced by filler (its
// quotes and newlines kept), so offsets and lines match the source and only code is matched in it.
// A # inside a string ("res://a#b.png") is not a comment; an escaped quote does not end a string.
function gdscriptCode(source) {
  return source.replace(/"""(?:[^\\]|\\[\s\S])*?(?:"""|$)|'''(?:[^\\]|\\[\s\S])*?(?:'''|$)|"(?:[^"\\\n]|\\[\s\S])*"?|'(?:[^'\\\n]|\\[\s\S])*'?|#[^\n]*/g, (token) => {
    if (token.startsWith("#")) return " ".repeat(token.length)
    const quote = token.slice(0, /^(?:"""|''')/.test(token) ? 3 : 1)
    const closed = token.length >= 2 * quote.length && token.endsWith(quote)
    return quote + token.slice(quote.length, closed ? token.length - quote.length : token.length).replace(/[^\n]/g, "_") + (closed ? quote : "")
  })
}

// check.gd's output read per file: the errors Godot printed before each file's marker are that file's.
function checkResults(output) {
  const state = { pending: [], results: [] }
  clean(output).split("\n").forEach((line) => {
    const marker = /^NURELCODE_CHECK (ok|failed) (res:\/\/.+)$/.exec(line.trim())
    if (!marker) return state.pending.push(line)
    state.results.push({ file: marker[2], ok: marker[1] === "ok", errors: parseErrors(state.pending.join("\n"), { fallback: marker[2] }).errors })
    state.pending = []
  })
  return state.results
}

// Godot 3 names whose Godot 4 class differs: anywhere marks a name no Godot 4 code uses; the rest
// count only where a class goes (extends, X.new(), a type after : or ->, as and is).
const CLASSES = {
  KinematicBody2D: ["CharacterBody2D", true], KinematicBody: ["CharacterBody3D", true], Spatial: ["Node3D", true], Position2D: ["Marker2D", true], Position3D: ["Marker3D", true],
  YSort: ["Node2D with y_sort_enabled = true", true], VisibilityNotifier2D: ["VisibleOnScreenNotifier2D", true], VisibilityNotifier: ["VisibleOnScreenNotifier3D", true],
  Navigation2D: ["NavigationRegion2D and NavigationServer2D", true], NavigationMeshInstance: ["NavigationRegion3D", true], GIProbe: ["VoxelGI", true], BakedLightmap: ["LightmapGI", true],
  ToolButton: ["Button with flat = true", true], VisualServer: ["RenderingServer", true], Physics2DServer: ["PhysicsServer2D", true], PoolStringArray: ["PackedStringArray", true],
  PoolIntArray: ["PackedInt32Array", true], PoolRealArray: ["PackedFloat32Array", true], PoolVector2Array: ["PackedVector2Array", true], PoolVector3Array: ["PackedVector3Array", true],
  PoolColorArray: ["PackedColorArray", true], PoolByteArray: ["PackedByteArray", true],
  Area: ["Area3D"], RigidBody: ["RigidBody3D"], StaticBody: ["StaticBody3D"], MeshInstance: ["MeshInstance3D"], Camera: ["Camera3D"], CollisionShape: ["CollisionShape3D"],
  CollisionPolygon: ["CollisionPolygon3D"], RayCast: ["RayCast3D"], Particles: ["GPUParticles3D"], Particles2D: ["GPUParticles2D"], Sprite: ["Sprite2D"], AnimatedSprite: ["AnimatedSprite2D"],
  DirectionalLight: ["DirectionalLight3D"], OmniLight: ["OmniLight3D"], SpotLight: ["SpotLight3D"], Navigation: ["NavigationRegion3D and NavigationServer3D"], PhysicsServer: ["PhysicsServer3D"],
  Reference: ["RefCounted"], File: ["FileAccess.open(path, FileAccess.READ)"], Directory: ["DirAccess.open(path)"],
  WebSocketServer: ["WebSocketMultiplayerPeer.create_server(port), or TCPServer with WebSocketPeer.accept_stream()"], WebSocketClient: ["WebSocketMultiplayerPeer.create_client(url), or WebSocketPeer.connect_to_url(url)"],
}
// Each Godot 3 idiom: its pattern, what it is and its Godot 4 form. A pattern marked raw is matched
// with string contents kept (a connect's method name); the rest with them blanked.
const IDIOMS = [
  [/\byield\s*\(/, "yield(...)", "await a signal: await get_tree().create_timer(0.5).timeout, await $Player.died"],
  [/^\s*export\b(?:\s*\([^)]*\))?\s+var\b/, "export var", "@export var name: Type (@export_range(0, 10) for a range)"],
  [/^\s*onready\s+var\b/, "onready var", "@onready var"],
  [/^\s*tool\s*$/, "tool", "@tool"],
  [/\bsetget\b/, "setget", "a property: var hp: int: set = set_hp, get = get_hp (or set(value): and get: blocks)"],
  [/\bconnect\(\s*"[^"]*"\s*,\s*[^,()]+,\s*"[^"]*"/, "connect(\"signal\", object, \"method\")", "signal_name.connect(object.method), or connect(\"signal\", object.method)", true],
  [/\bmove_and_slide\(\s*[^)\s]/, "move_and_slide(velocity, ...)", "set velocity (and up_direction) on the CharacterBody, then call move_and_slide() without arguments; it returns whether it collided"],
  [/\bmove_and_slide_with_snap\(/, "move_and_slide_with_snap(...)", "floor_snap_length, then move_and_slide() without arguments"],
  [/\.instance\(\s*\)/, ".instance()", ".instantiate()"],
  [/\brand_range\(/, "rand_range()", "randf_range() (randi_range() for integers)"],
  [/\bdeg2rad\(/, "deg2rad()", "deg_to_rad()"],
  [/\brad2deg\(/, "rad2deg()", "rad_to_deg()"],
  [/\bstepify\(/, "stepify()", "snapped()"],
  [/\b(?:str2var|var2str|bytes2var|var2bytes)\(/, "str2var() and the like", "str_to_var(), var_to_str(), bytes_to_var(), var_to_bytes()"],
  [/\bOS\.get_ticks_m(?:sec|icro)\(/, "OS.get_ticks_msec()", "Time.get_ticks_msec()"],
  [/\.empty\(\)/, ".empty()", ".is_empty()"],
  [/\bfuncref\(/, "funcref()", "a Callable: object.method, or Callable(object, \"method\")"],
  [/\b(?:remote|remotesync|master|puppet|puppetsync)\s+func\b/, "remote func", "@rpc func (with @rpc(\"any_peer\") and the like)"],
  [/^\s*update\(\)/, "update()", "queue_redraw()"],
  [/\bTween\.new\(\)|\$Tween\b/, "a Tween node", "var tween := create_tween(), then tween.tween_property(...)"],
  [/\bget_world\(\)/, "get_world()", "get_world_3d()"],
  [/\bBUTTON_(?:LEFT|RIGHT|MIDDLE|WHEEL_UP|WHEEL_DOWN)\b/, "BUTTON_LEFT and the like", "MOUSE_BUTTON_LEFT and the like"],
  [/\bJSON\.print\(|\bto_json\(/, "JSON.print() or to_json()", "JSON.stringify()"],
  [/\bJSON\.parse\(|\bparse_json\(/, "JSON.parse() or parse_json()", "JSON.parse_string(text), which returns the value or null"],
  [/\bOS\.(?:window_size|set_window_size|window_fullscreen)\b/, "OS.window_size and the like", "get_window().size, DisplayServer.window_set_mode()"],
  [/(?:^|[^.\w])translation\s*[-+*/]?=|\.translation\b/, "translation", "position"],
  [/\.(?:set|get)_cellv\(/, "set_cellv() or get_cellv()", "a TileMapLayer's set_cell(Vector2i coords, source_id, atlas_coords) and get_cell_source_id()"],
]

/**
 * The Godot 3 idioms in one file's text (a .gd script, or a .tscn or .tres scene), each as
 * { at: "file:line", found, use } with its Godot 4 form. Comments are skipped, and string contents
 * too unless the idiom needs them.
 */
export function lintGodot3(source, file) {
  const scene = /\.t(?:scn|res)$/.test(file)
  return String(source).split("\n").flatMap((line, index) => {
    const at = `${file}:${index + 1}`
    if (scene) return [...index === 0 && /^\[gd_(?:scene|resource)\b[^\]]*\bformat=2\b/.test(line) ? [{ at, found: "format=2", use: "Godot 4's format=3: build the scene again with Godot 4 node types (a builder script, or edit it)" }] : [],
      ...[...line.matchAll(/\btype="(\w+)"/g)].filter((match) => Object.hasOwn(CLASSES, match[1])).map((match) => ({ at, found: match[1], use: CLASSES[match[1]][0] }))]
    const code = line.replace(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|#.*$/g, (all, string) => string ?? "")
    const bare = code.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, "\"\"")
    const names = [...bare.matchAll(/\b[A-Z]\w*\b/g)].map((match) => match[0]).filter((name) => Object.hasOwn(CLASSES, name))
      .filter((name) => CLASSES[name][1] || new RegExp(`(?:\\bextends\\s+|(?::|->|\\bas|\\bis)\\s*)${escapeRegExp(name)}\\b|\\b${escapeRegExp(name)}\\.new\\(`).test(bare))
    return [...IDIOMS.filter(([pattern, , , raw]) => pattern.test(raw ? code : bare)).map(([, found, use]) => ({ at, found, use })),
      ...[...new Set(names)].map((name) => ({ at, found: name, use: CLASSES[name][0] }))]
  })
}

/**
 * A .tscn or .tres read without Godot, for a model: its nodes as an indented tree with their types,
 * scripts, instanced scenes and shapes, its signal connections, the ext_resource paths that do not
 * exist (missing, a Set of res:// paths) and the problems it shows: bodies without a collision
 * shape, a collision shape without a shape, a parent not in the scene, a connection whose method is
 * not in its target's script (scripts: a Map of res:// path to source), a 2D script on a 3D node or
 * the reverse, and Godot 3 types or format.
 */
export function sceneSummary(text, { file, missing = new Set(), scripts = new Map() } = {}) {
  const sections = String(text).split("\n").reduce((all, line) => {
    const head = /^\[(\w+)(.*)\]\s*$/.exec(line.trim())
    if (head) all.push({ tag: head[1], attrs: attributes(head[2]), props: {} })
    const property = !head && all.length && /^([\w/:.]+)\s*=\s*(.*)$/.exec(line)
    if (property) all.at(-1).props[property[1]] = property[2].trim()
    return all
  }, [])
  const header = sections[0]
  if (!header || !["gd_scene", "gd_resource"].includes(header.tag)) throw new Error(`${file} is not a text scene or resource (it starts with no [gd_scene] or [gd_resource])`)
  const ext = new Map(sections.filter((section) => section.tag === "ext_resource").map((section) => [section.attrs.id, section.attrs]))
  const sub = new Map(sections.filter((section) => section.tag === "sub_resource").map((section) => [section.attrs.id, section.attrs]))
  const absent = [...ext.values()].filter((item) => item.path && missing.has(item.path)).map((item) => `${item.path} (${item.type ?? "resource"})`)
  const godot3 = lintGodot3(text, file).map((hit) => `${hit.at}: ${hit.found} is Godot 3; Godot 4 has ${hit.use}`)
  if (header.tag === "gd_resource") return { resource: file, type: header.attrs.type, format: Number(header.attrs.format), resources: ext.size, subresources: sub.size, missing: absent, warnings: godot3.slice(0, 12) }
  const reference = (value) => /^(?:Ext|Sub)Resource\(\s*"([^"]+)"\s*\)$/.exec(value ?? "")?.[1]
  const nodes = sections.filter((section) => section.tag === "node").map((section) => {
    const parent = section.attrs.parent
    const key = parent === undefined ? "." : parent === "." ? section.attrs.name : `${parent}/${section.attrs.name}`
    const instance = ext.get(reference(section.attrs.instance))?.path
    return { key, name: section.attrs.name, parent, type: section.attrs.type, instance, script: ext.get(reference(section.props.script))?.path,
      shape: sub.get(reference(section.props.shape) ?? reference(section.props.polygon))?.type ?? (section.props.shape || section.props.polygon ? "set" : undefined), groups: section.attrs.groups }
  })
  const keys = new Set(nodes.map((node) => node.key))
  const children = (key) => nodes.filter((node) => node.parent !== undefined && (node.parent === "." ? "." : node.parent) === key)
  const dimension = (name) => /2D$/.test(name ?? "") ? "2D" : /3D$/.test(name ?? "") ? "3D" : undefined
  const extending = (script) => /^\s*extends\s+(\w+)/m.exec(scripts.get(script) ?? "")?.[1]
  const connections = sections.filter((section) => section.tag === "connection").map((section) => section.attrs)
  const target = (path) => nodes.find((node) => node.key === path)
  // A node as a model finds it: the root by its name, any other by its path.
  const shown = (node) => node.key === "." ? node.name : node.key
  const warnings = [
    ...nodes.filter((node) => node.parent !== undefined && node.parent !== "." && !keys.has(node.parent)).map((node) => `${shown(node)}: its parent ${node.parent} is not in the scene`),
    ...nodes.filter((node) => /^(?:CharacterBody|RigidBody|StaticBody|AnimatableBody|Area)(?:2D|3D)$/.test(node.type ?? "") && !children(node.key).some((child) => /^Collision(?:Shape|Polygon)(?:2D|3D)$/.test(child.type ?? "") || child.instance))
      .map((node) => `${shown(node)} (${node.type}) has no collision shape child in this scene, so it collides with nothing`),
    ...nodes.filter((node) => /^CollisionShape(?:2D|3D)$/.test(node.type ?? "") && !node.shape).map((node) => `${shown(node)} (${node.type}) has no shape set`),
    ...nodes.filter((node) => node.script && node.type && dimension(extending(node.script)) && dimension(node.type) && dimension(extending(node.script)) !== dimension(node.type))
      .map((node) => `${shown(node)} is a ${node.type}, but its script ${node.script} extends ${extending(node.script)}`),
    ...connections.filter((item) => {
      const script = target(item.to)?.script
      if (!target(item.to) || !script && target(item.to).instance) return false
      return !script || scripts.has(script) && !new RegExp(`^\\s*(?:static\\s+)?func\\s+${escapeRegExp(item.method)}\\s*\\(`, "m").test(scripts.get(script))
    }).map((item) => `the ${item.signal} connection from ${item.from} calls ${item.method}, which ${target(item.to).script ? `${target(item.to).script} does not define` : `${shown(target(item.to))} has no script to define`}`),
    ...godot3,
  ]
  const depth = (node) => node.parent === undefined ? 0 : node.parent === "." ? 1 : node.parent.split("/").length + 1
  const lines = nodes.map((node) => `${"  ".repeat(depth(node))}${node.name} (${node.type ?? (node.instance ? `instance of ${node.instance}` : "inherited")})${node.type && node.instance ? ` instance of ${node.instance}` : ""}`
    + `${node.script ? ` script ${node.script}` : ""}${node.shape && node.shape !== "set" ? ` shape ${node.shape}` : ""}${node.groups ? ` groups ${node.groups}` : ""}`)
  return { scene: file, format: Number(header.attrs.format), nodes: nodes.length, tree: [...lines.slice(0, 150), ...lines.length > 150 ? [`… and ${lines.length - 150} more nodes`] : []].join("\n"),
    connections: connections.slice(0, 40).map((item) => `${item.from}.${item.signal} → ${item.to}:${item.method}`), missing: absent, warnings: warnings.slice(0, 20) }
}

/** sceneSummary of a scene file in project (by res:// path), with its missing resources and its scripts read. */
export async function summarizeScene(project, res) {
  const file = path.join(project, res.replace(/^res:\/\//, ""))
  const text = await readFile(file, "utf8").catch(() => { throw new Error(`There is no ${res} in the project`) })
  const paths = [...new Set([...text.matchAll(/^\[ext_resource\b[^\n]*?\bpath="(res:\/\/[^"]+)"/gm)].map((match) => match[1]))]
  const present = await Promise.all(paths.map((item) => access(path.join(project, item.slice(6))).then(() => true, () => false)))
  const scripts = new Map((await Promise.all(paths.filter((item, index) => present[index] && item.endsWith(".gd"))
    .map(async (item) => [item, await readFile(path.join(project, item.slice(6)), "utf8").catch(() => "")]))))
  return sceneSummary(text, { file: res, missing: new Set(paths.filter((_, index) => !present[index])), scripts })
}

const idiomLine = (hit) => `${hit.at}: ${hit.found} → ${hit.use}`

// One line about a scene a script wrote: its nodes and the problems found in it.
function sceneLine(summary) {
  const problems = [...summary.missing.map((item) => `missing ${item}`), ...summary.warnings]
  return `${summary.scene ?? summary.resource}: ${summary.nodes ?? summary.resources} ${summary.scene ? "nodes" : "resources"}${problems.length ? `; ${problems.slice(0, 3).join("; ")}` : ", no problems found"}`
}

// The attributes of a section header: key=value pairs, a quoted value unquoted.
function attributes(text) {
  return Object.fromEntries([...text.matchAll(/(\w+)=("(?:[^"\\]|\\.)*"|\[[^\]]*\]|\S+)/g)].map((match) => [match[1], match[2].startsWith("\"") ? JSON.parse(match[2]) : match[2]]))
}

// The project's import made fresh: none when importFresh says so, else godot --import (which
// imports 3D scenes, images, audio and fonts as well as scripts) under the project's lock, asked
// again once the lock is held, since another call may have imported meanwhile. made names the .uid
// and .import files the import added; unimported the files it left without a .import.
async function ensureImport(job) {
  const project = job.plan.project
  // A fresh import still names the files it could not import, without importing them again.
  // Reuse the validated listing within this action only. Re-list across
  // mutations and lock waits so another editor's changes still invalidate it.
  const listed = await projectFiles(project)
  const fresh = await importFresh(project, job.godot, listed)
  if (fresh) return { state: "fresh", made: [], unimported: fresh, files: listed }
  return withProject(job, async () => {
    const before = await projectFiles(project)
    const settled = await importFresh(project, job.godot, before)
    if (settled) return { state: "fresh", made: [], unimported: settled, files: before }
    const ran = await job.run(["--import"])
    const files = await projectFiles(project)
    if (!ran.passed) return { state: "failed", files, note: runNote(ran, "import") ?? `godot --import failed (exit code ${ran.code})`, errors: parseErrors(ran.stderr).errors.slice(0, 8), made: [], unimported: [] }
    const marker = await writeMarker(project, job.godot, files)
    return { state: `imported in ${Math.round(ran.elapsedMs / 100) / 10} s`, made: madeFiles(before, files), unimported: marker.unimported, files }
  })
}

/**
 * Whether the last import this Godot made is still fresh: no file was added, removed or changed
 * since (by count, the name, size and time of every file, and of each file Godot imports), every such file
 * has its .import (or the import already could not make one for it, unchanged since), and
 * .godot/imported is there. A marker that is missing, unreadable or damaged says it is not.
 * Resolves the files still without a .import when it is fresh, else undefined.
 */
async function importFresh(project, godot, listed) {
  const marker = await readFile(path.join(project, MARKER), "utf8").then((text) => JSON.parse(text)).catch(() => undefined)
  if (listed.truncated || marker?.godot !== godot.executable || marker.files !== listed.entries.length || marker.listing !== listingDigest(listed)) return
  const assets = importState(listed)
  if (marker.assets !== assets.digest || assets.unimported.some((name) => !(marker.unimported ?? []).includes(name))) return
  if (assets.count && !await access(path.join(project, ".godot", "imported")).then(() => true, () => false)) return
  return assets.unimported
}

// The files of a listing Godot imports: how many, a digest of their names, sizes and times, and
// those without a .import beside them.
function importState(listed) {
  const names = new Set(listed.entries.map((entry) => entry.name))
  const assets = listed.entries.filter((entry) => IMPORTED.has(path.extname(entry.name).slice(1).toLowerCase())).sort((a, b) => a.name.localeCompare(b.name))
  return { count: assets.length, digest: createHash("sha256").update(assets.map((entry) => `${entry.name}\0${entry.size}\0${entry.mtimeMs}`).join("\n")).digest("hex"),
    unimported: assets.filter((entry) => !names.has(`${entry.name}.import`)).map((entry) => entry.name) }
}

// A digest of every file of a listing: its name, size and time.
function listingDigest(listed) {
  return createHash("sha256").update(listed.entries.map((entry) => `${entry.name}\0${entry.size}\0${entry.mtimeMs}`).sort().join("\n")).digest("hex")
}

// The .uid and .import files Godot added beside their sources since before (a projectFiles listing).
// Godot 4 keeps a script's or asset's id in them, so they belong in the repository.
function madeFiles(before, after) {
  const known = new Set(before.entries.map((file) => file.name))
  return after.entries.filter((file) => /\.(?:uid|import)$/.test(file.name) && !known.has(file.name)).map((file) => file.name)
}

// What a result says about those files, so a coder commits them and its worktree is not retained.
// A .import holds an asset's import settings and id: main's Godot needs it to load the art.
function madeNote(made) {
  const art = made.filter((name) => name.endsWith(".import"))
  return made.length ? { made: `Godot made ${made.length} file${made.length === 1 ? "" : "s"} beside their sources (${made.slice(0, 8).join(", ")}${made.length > 8 ? ", …" : ""}); they belong in the repository: commit them with your work.`
    + `${art.length ? ` The ${art.length} .import file${art.length === 1 ? " is" : "s are"} how Godot loads the art (models, textures, sounds, fonts): without them in the commit, main's Godot cannot load those assets as you do.` : ""}` } : {}
}

// The import's marker: this Godot, the time, the file count and importState's digest, and the files
// the import left without a .import. Resolves what it wrote.
async function writeMarker(project, godot, files) {
  const assets = importState(files)
  // Freshness compares the listing itself, never times against the clock: a file the import wrote in
  // the marker's own millisecond, or one dated in the future, would otherwise hide or fake a change.
  const marker = { godot: godot.executable, at: Date.now(), files: files.entries.length, listing: listingDigest(files), assets: assets.digest, unimported: assets.unimported }
  await mkdir(path.join(project, ".godot"), { recursive: true })
  // Whatever stood there (an unreadable file, a folder) is replaced.
  await rm(path.join(project, MARKER), { recursive: true, force: true })
  await writeFile(path.join(project, MARKER), JSON.stringify(marker))
  return marker
}

// Work that runs Godot's editor on the project (an import, an export) under the project's lock in
// the workspace's .nurel/godot/locks, so two never write its .godot at once; a second waits its turn.
async function withProject(job, work) {
  const locks = await godotFolder(job.workspace, "locks")
  const name = createHash("sha256").update(job.plan.project).digest("hex").slice(0, 16)
  return withLock(path.join(locks, `${name}.lock`), work, { timeoutMs: Math.max(1000, Math.min(job.deadline, Date.now() + job.plan.timeoutMs * 2) - Date.now()), operation: `godot ${job.plan.action}` })
}

/**
 * The project's files outside its dot-folders (.godot, .git, .nurel), node_modules and the folders
 * Godot ignores (a .gdignore in them), up to LIMITS.files: { entries: [{ name (relative, with /),
 * mtimeMs, size }], truncated }.
 */
async function projectFiles(project) {
  const entries = []
  const pending = [""]
  while (pending.length && entries.length < LIMITS.files) {
    const folder = pending.shift()
    const items = await readdir(path.join(project, folder), { withFileTypes: true }).catch(() => [])
    if (folder && items.some((item) => item.name === ".gdignore")) continue
    const kept = items.filter((item) => !item.name.startsWith(".") && item.name !== "node_modules")
    kept.filter((item) => item.isDirectory()).forEach((item) => pending.push(folder ? `${folder}/${item.name}` : item.name))
    const files = await Promise.all(kept.filter((item) => item.isFile()).map(async (item) => {
      const name = folder ? `${folder}/${item.name}` : item.name
      const info = await stat(path.join(project, name)).catch(() => ({ mtimeMs: 0, size: 0 }))
      return { name, mtimeMs: info.mtimeMs, size: info.size }
    }))
    files.forEach((file) => entries.push(file))
  }
  return { entries: entries.slice(0, LIMITS.files), truncated: entries.length >= LIMITS.files || pending.length > 0 }
}

// The project's files (relative to it) changed since base, or uncommitted, for check to take first;
// none outside a Git repository.
async function changedFiles(project, base) {
  const lines = async (args) => (await runGit(project, args).catch(() => Buffer.alloc(0))).toString("utf8").split("\0").filter(Boolean)
  return new Set([...await lines(["diff", "--name-only", "-z", "--relative", base ?? "HEAD"]), ...await lines(["ls-files", "--others", "--exclude-standard", "-z"])])
}

// What the project should hear besides its errors: a .gitignore without .godot/, or one that
// ignores the .import files the import made (made), which main needs.
async function projectNotes(project, made = []) {
  const ignores = (name) => runGit(project, ["check-ignore", "-q", name]).then(() => true, (error) => error.code === 1 ? false : undefined)
  const art = made.find((name) => name.endsWith(".import"))
  return [...await ignores(".godot/") === false ? ["Add .godot/ to the project's .gitignore: it is Godot's import cache, rebuilt by check, and never belongs in a commit."] : [],
    ...art && await ignores(art) ? [`The project's .gitignore ignores ${art}: un-ignore the .import files (main's Godot needs them to load the art) and commit them.`] : []]
}

/**
 * The project's Web export preset, by name: the first preset whose platform is Web, else one added
 * to export_presets.cfg (made when missing) with threads off, which the no-threads templates serve.
 */
export async function ensurePreset(project) {
  const file = path.join(project, "export_presets.cfg")
  const text = await readFile(file, "utf8").catch((error) => { if (error.code === "ENOENT") return ""; throw error })
  const updated = webPreset(text)
  if (updated.added) await writeFile(file, updated.text)
  return { name: updated.name, added: updated.added }
}

/** export_presets.cfg's text with a Web preset: { text, name, added }, added when it had none. */
export function webPreset(text) {
  const presets = [...text.matchAll(/^\[preset\.(\d+)\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/gm)].map((match) => ({ index: Number(match[1]), body: match[2] }))
  const web = presets.find((preset) => /^platform\s*=\s*"Web"\s*$/m.test(preset.body))
  if (web) return { text, name: /^name\s*=\s*"((?:[^"\\]|\\.)*)"\s*$/m.exec(web.body)?.[1] ?? "Web", added: false }
  const index = presets.length ? Math.max(...presets.map((preset) => preset.index)) + 1 : 0
  const names = new Set(presets.map((preset) => /^name\s*=\s*"((?:[^"\\]|\\.)*)"/m.exec(preset.body)?.[1]))
  const name = names.has("Web") ? "Web (NurelCode)" : "Web"
  const section = [`[preset.${index}]`, "", `name="${name}"`, "platform=\"Web\"", "runnable=true", "export_filter=\"all_resources\"", "include_filter=\"\"", "exclude_filter=\"\"", "export_path=\"\"", "",
    `[preset.${index}.options]`, "", "custom_template/debug=\"\"", "custom_template/release=\"\"", "variant/extensions_support=false", "variant/thread_support=false", ""].join("\n")
  return { text: `${text}${text && !text.endsWith("\n\n") ? text.endsWith("\n") ? "\n" : "\n\n" : ""}${section}`, name, added: true }
}

// Whole builds beyond the newest LIMITS.builds (counting the one just made) go, each an engine of
// about 40 MB, except those a project's link names and any a listening process (src/services.js, as
// /services lists it) works in or names in its command: a server started on a build answered 404 once
// its folder went. A build's name is unique, so it is found in a relative or absolute path alike.
// When the listeners cannot all be read, or one's process cannot be found, every build stays this
// time; one whose folder cannot be read (on macOS one exiting as it is read; on Linux an undumpable
// one) still counts by its command. A build still being written is hidden and stays, unless an
// export that crashed left it.
async function pruneBuilds(folder, made) {
  const names = await readdir(folder)
  const abandoned = names.filter((name) => Number(/^\.building-(\d+)-[0-9a-f]{8}$/.exec(name)?.[1]) < Date.now() - ABANDONED_MS)
  const older = names.filter((name) => /^web-\d+-[0-9a-f]{8}$/.test(name) && name !== made).sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1])).slice(LIMITS.builds - 1)
  const [services, linked] = await Promise.all([older.length ? listServices({ complete: true }).catch(() => undefined) : [],
    Promise.all(names.filter((name) => /^current(?:-[\w-]+(?:\.[0-9a-f]{8})?)?$/.test(name)).map((name) => readlink(path.join(folder, name)).then((target) => path.basename(path.resolve(folder, target)), () => "")))])
  const used = services?.map((service) => `${service.process.cwd} ${service.process.command}`).join("\n")
  const unused = used === undefined ? [] : older.filter((name) => !linked.includes(name) && !used.includes(name))
  await Promise.all([...abandoned, ...unused].map((name) => rm(path.join(folder, name), { recursive: true, force: true })))
}

// The workspace's .nurel/godot/<name>, made when missing and refused when a link leads it out. A
// .nurel made here ignores itself in Git, as the image library's does, so a build never reaches a commit.
async function godotFolder(workspace, name) {
  const root = await realpath(workspace)
  const folder = path.join(root, ".nurel", "godot", name)
  await mkdir(folder, { recursive: true })
  await writeFile(path.join(root, ".nurel", ".gitignore"), "*\n", { flag: "wx" }).catch(() => {})
  const real = await realpath(folder)
  if (!inside(root, real)) throw new Error("NurelCode's .nurel/godot must stay inside the workspace")
  return real
}

// A build served from a free loopback port (the system's pick, never a common one) and shot as
// workflow_app_view shoots a page, recorded for its task with its project and build. loading is what
// the export could not load; with what the page could not, they are errors, never a pass.
async function shootBuild(job, folder, build, loading = []) {
  const server = await serveFolder(folder)
  const shot = await job.shoot({ workspace: job.workspace, registry: job.registry, context: job.context, url: `${server.url}/index.html`,
    args: { ...job.plan.view, wait_ms: job.plan.view.wait_ms ?? SETTLE_MS, ready: { expression: GODOT_STARTED, timeoutMs: job.startMs } }, native: job.native, unseen: UNSEEN }).finally(() => server.close())
  const result = shot.result
  const found = pageErrors(result.consoleErrors, result.pageErrors)
  const unloaded = [...new Set([...loading, ...loadFailures([...result.consoleErrors, ...result.consoleWarnings])])].filter((line) => !found.errors.some((error) => error.includes(line)))
  const console = { ...found, errors: [...found.errors, ...unloaded] }
  const unloadable = loading.length || console.errors.some((error) => LOAD_FAILURE.test(error))
  const started = result.ready ?? shot.fields.ready ?? {}
  // When the engine never started, the shot shows its loading screen: the console's last lines say why.
  const tail = [...console.errors, ...result.consoleWarnings].slice(-5)
  const stopped = started.failed ? `The engine failed to start: ${started.failed}` : started.timedOut ? `The engine did not start within ${Math.round(job.startMs / 1000)} s` : undefined
  const engine = stopped ? `${stopped}${tail.length ? `; the console's last lines: ${tail.join(" | ")}` : "; the console logged no errors"}`
    : Number.isFinite(started.ms) ? `started in ${(started.ms / 1000).toFixed(1)} s` : undefined
  // The record keeps the startup's outcome, so the reviewer, /screens and the gallery read the frames
  // of a game that never ran as diagnostic, never as the game.
  const diagnostic = stopped && `Diagnostic only: ${engine}. These frames show the page before the game ran; the game is unassessed.`
  const recorded = await recordShot(job.workspace, shot.id, { source: "godot", agent: job.agent, session: job.context.sessionID ?? null, message: job.context.messageID ?? null,
    call: job.context.callID ?? null, ...job.owner, ...shot.fields, project: job.plan.shown, build, ...engine ? { engine } : {},
    ...diagnostic ? { diagnostic: true, warning: engine, description: diagnostic } : {} })
  return { ...engine ? { engine } : {},
    screenshot: result.screenshot, cite: `screens: ${shot.id}`, ...(result.frames ? { frames: result.frames, motion: result.motion } : {}), ...(result.subject ? { subject: result.subject } : {}),
    description: diagnostic || result.description, ...(result.probe ? { probe: result.probe } : {}), errors: console.errors.slice(0, 12), ...(console.warnings.length ? { warnings: console.warnings.slice(0, 5) } : {}),
    ...(result.failedRequests.length ? { failedRequests: result.failedRequests } : {}), ...(recorded.images.length ? { images: recorded.images } : {}),
    note: stopped ? "The shot shows the page before the game ran: fix why the engine did not start (above), check, and export again."
      : unloadable ? LOAD_NOTE : console.errors.length ? "The game logged errors in the browser: fix them, check, and export again." : "Judge the shot against the task; export again after changes." }
}

// The lines among lines that say Godot could not load a resource, each as its message (its level and
// color codes gone), once.
function loadFailures(lines) {
  return [...new Set(lines.map((line) => clean(line).trim().replace(/^(?:USER )?(?:SCRIPT )?(?:ERROR|WARNING): /, "").split("\n")[0].slice(0, 300)).filter((line) => LOAD_FAILURE.test(line)))]
}

// A static server for one build on 127.0.0.1 at a port the system picks. A build's files have plain
// names, so a path is never decoded and an encoded one finds nothing. Cross-origin isolation headers
// let a build with threads run too; the no-threads build needs none.
function serveFolder(folder) {
  const server = http.createServer(async (request, response) => {
    if (!URL.canParse(request.url, "http://127.0.0.1")) return response.writeHead(400).end()
    const name = new URL(request.url, "http://127.0.0.1").pathname
    const file = path.join(folder, path.normalize(name === "/" ? "/index.html" : name))
    if (!file.startsWith(`${folder}${path.sep}`)) return response.writeHead(404).end()
    const body = await readFile(file).catch(() => undefined)
    if (!body) return response.writeHead(404).end()
    response.writeHead(200, { "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream", "Cache-Control": "no-store",
      "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }).end(body)
  })
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((done) => { server.closeAllConnections(); server.close(done) }) }))
  })
}

// One Godot run: headless, its log in the run's scratch folder, no credentials or Git variables,
// output kept up to 1 MB, the process group stopped at deadline. HOME is the run's scratch folder too:
// even a self-contained Godot (./install.js) keeps a project's user:// data under the user's own
// Godot folder, and any other Godot its settings, so a run leaves nothing there (and no user:// state
// from an earlier call). watch ends a run that a script error left idle (STALL_MS), as stalled; a log
// past LOG_BYTES ends any run, as logFull.
async function runInGodot({ godot, project, argv, scratch, deadline, signal, env, machine, watch = false }) {
  const log = path.join(scratch, `godot-${randomUUID().slice(0, 8)}.log`)
  const home = path.join(scratch, "home")
  await mkdir(home, { recursive: true })
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`
  const command = ["exec", ...[godot.executable, "--headless", "--log-file", log, "--path", project, ...argv].map(quote)].join(" ")
  const stall = new AbortController()
  const watching = watchLog(log, stall, watch)
  return (machine?.run ?? runBoundedCommand)({ directory: project, command, deadline, signal: signal ? AbortSignal.any([signal, stall.signal]) : stall.signal,
    maxOutputBytes: OUTPUT_BYTES, killDelayMs: KILL_GRACE_MS,
    env: { ...env, HOME: home, XDG_DATA_HOME: path.join(home, "data"), XDG_CONFIG_HOME: path.join(home, "config"), XDG_CACHE_HOME: path.join(home, "cache"), ...godot.env } })
    .then((ran) => ({ ...ran, stalled: stall.signal.aborted && !signal?.aborted && !watching.full, ...(watching.full ? { logFull: true } : {}) }))
    .finally(() => clearInterval(watching.timer))
}

// Polls a run's log. Past LOG_BYTES the run is aborted (full). With stalls: once the log holds a script
// error that stopped _initialize (or _init), which then never reaches quit(), and stops growing for
// STALL_MS, the run is aborted. An error in a function _initialize calls only ends that function, so
// it alone stops nothing. Only what was added since the last look is read, at most LOG_READ_BYTES at a
// time, with the end of the last read carried over (an error and its "at:" line can be split between
// two); once failed, nothing more is read. A look still reading when the next is due lets it pass.
function watchLog(log, controller, stalls) {
  const seen = { size: 0, read: 0, carry: "", since: Date.now(), failed: false, full: false, looking: false }
  seen.timer = setInterval(async () => {
    if (seen.looking) return
    seen.looking = true
    const size = (await stat(log).catch(() => undefined))?.size ?? 0
    if (size > LOG_BYTES) {
      seen.full = true
      controller.abort()
    }
    if (size !== seen.size) Object.assign(seen, { size, since: Date.now() })
    if (stalls && !seen.failed && seen.read < size) {
      const length = Math.min(size - seen.read, LOG_READ_BYTES)
      const bytes = await open(log, "r").then((handle) => handle.read(Buffer.alloc(length), 0, length, seen.read)
        .then((got) => got.buffer.subarray(0, got.bytesRead)).finally(() => handle.close())).catch(() => Buffer.alloc(0))
      const text = `${seen.carry}${bytes.toString("latin1")}`
      Object.assign(seen, { read: seen.read + bytes.length, carry: text.slice(-4096), failed: /SCRIPT ERROR:[^\n]*\n\s*at: _init(?:ialize)? \(/.test(text) })
    }
    if (seen.failed && Date.now() - seen.since >= STALL_MS) controller.abort()
    seen.looking = false
  }, 500)
  return seen
}

// An export or a test run takes one of the machine's heavy-command slots, waiting at most the
// machine's wait time (and never past the deadline), held for the run's budget. ready() is asked
// again once it is held, and a refusal lets it go at once.
async function heavySlot(job) {
  const settings = job.machine && await job.machine.settings()
  const held = settings && await job.machine.acquire({ command: `godot ${job.plan.action} ${job.plan.shown}`, project: job.workspace, until: Math.min(job.deadline, Date.now() + settings.waitMs),
    holdMs: job.plan.timeoutMs + 60000, signal: job.context.abort,
    onWait: (turn) => job.context.metadata?.({ title: `Godot: waiting for a heavy-command slot (${turn.ahead} ahead)` }) })
  await job.ready().catch(async (error) => {
    await held?.release().catch(() => undefined)
    throw error
  })
  return held
}

async function requireProject(root, given) {
  if (given !== undefined) {
    if (typeof given !== "string" || !given || given.includes("\0")) throw new Error("path names the Godot project folder inside your folder")
    const folder = path.basename(given) === PROJECT_FILE ? path.dirname(given) : given
    const real = await realpath(path.resolve(root, folder)).catch(() => { throw new Error(`There is no folder ${given} in ${root}`) })
    if (real !== root && !inside(root, real)) throw new Error(`The project ${given} is outside your folder (${root})`)
    await access(path.join(real, PROJECT_FILE)).catch(() => { throw new Error(`${given} holds no project.godot. ${NEW_PROJECT}`) })
    return real
  }
  const found = await findProjects(root)
  if (found.length === 1) return found[0]
  if (!found.length) throw new Error(`There is no project.godot in ${root} or the folders below it. ${NEW_PROJECT}`)
  throw new Error(`Several Godot projects are here (${found.map((folder) => path.relative(root, folder) || ".").join(", ")}): name one in path`)
}

/**
 * The folders holding a project.godot: root itself, else those up to three levels below it, never
 * inside dot-folders, node_modules or addons, nor inside a project found. The merge gate checks each.
 */
export async function findProjects(root) {
  const holds = (folder) => access(path.join(folder, PROJECT_FILE)).then(() => true, () => false)
  if (await holds(root)) return [root]
  return [1, 2, 3].reduce(async (previous) => {
    const state = await previous
    const folders = (await Promise.all(state.searched.map(async (folder) => (await readdir(folder, { withFileTypes: true }).catch(() => []))
      .filter((item) => item.isDirectory() && !item.name.startsWith(".") && !["node_modules", "addons"].includes(item.name)).map((item) => path.join(folder, item.name))))).flat().slice(0, 2000)
    const projects = await Promise.all(folders.map(holds))
    return { searched: folders.filter((_, index) => !projects[index]), found: [...state.found, ...folders.filter((_, index) => projects[index])] }
  }, Promise.resolve({ searched: [root], found: [] })).then((state) => state.found)
}

async function requireScript(root, project, script) {
  if (typeof script !== "string" || !script.trim()) throw new Error("script names the .gd file to run, or holds its GDScript source")
  if (script.includes("\n")) {
    requireMainLoop(script)
    return { inline: script, shown: "inline script" }
  }
  if (!script.endsWith(".gd")) throw new Error("script names a .gd file in the project, or holds the GDScript source itself (several lines)")
  const file = await resolveIn(root, project, script)
  requireMainLoop(await readFile(file, "utf8"))
  return { file, shown: inside(project, file) ? `res://${path.relative(project, file).replaceAll(path.sep, "/")}` : path.relative(root, file) }
}

// The script's own extends line (a top-level one, after any class_name on the same line); one that
// extends a script by path may be a SceneTree too.
function requireMainLoop(source) {
  if (/^(?:class_name\s+\w+\s+)?extends\s+"/m.test(source)) return
  const base = /^(?:class_name\s+\w+\s+)?extends\s+(\w+)/m.exec(source)?.[1]
  if (!["SceneTree", "MainLoop"].includes(base)) throw new Error(`${base ? `The script extends ${base}. ` : "The script has no extends line. "}${MAIN_LOOP}`)
}

// A scene by res:// path or a path inside the project, else the project's main scene; scene reads
// text scenes and resources, audit runs scenes.
async function requireScene(project, scene, action) {
  const given = scene ?? await mainScene(project)
  if (!given) throw new Error("The project has no main scene (run/main_scene in project.godot): name one in scene")
  if (typeof given !== "string" || given.includes("\0")) throw new Error("scene names a .tscn file in the project")
  const types = action === "scene" ? [".tscn", ".tres"] : [".tscn", ".scn"]
  if (!types.includes(path.extname(given).toLowerCase())) throw new Error(`${action} takes a ${types.join(" or ")} file${action === "scene" ? " (text formats; Godot writes these by default)" : ""}`)
  const named = given.startsWith("res://") ? path.join(project, given.slice(6)) : path.resolve(project, given)
  const file = await realpath(named).catch(() => { throw new Error(`There is no ${given} in the project`) })
  if (!inside(project, file)) throw new Error(`The scene ${given} is outside the project`)
  return { file, res: `res://${path.relative(project, file).replaceAll(path.sep, "/")}` }
}

// project.godot's main scene as a res:// path; a uid:// one is found by the uid its scene declares.
async function mainScene(project) {
  const text = await readFile(path.join(project, PROJECT_FILE), "utf8").catch(() => "")
  const named = /^run\/main_scene\s*=\s*"([^"]+)"/m.exec(text)?.[1]
  if (!named?.startsWith("uid://")) return named
  const scenes = (await projectFiles(project)).entries.filter((file) => file.name.endsWith(".tscn")).slice(0, 2000)
  // The UID is in the header. Read a bounded batch at a time and stop
  // before loading the rest of a large project (including embedded meshes).
  for (let offset = 0; offset < scenes.length; offset += 16) {
    const batch = scenes.slice(offset, offset + 16)
    const matches = await Promise.all(batch.map(async (file) => {
      const handle = await open(path.join(project, file.name), "r").catch(() => undefined)
      if (!handle) return false
      try {
        for await (const line of handle.readLines({ highWaterMark: 4096 })) return line.includes(`uid="${named}"`)
        return false
      } finally { await handle.close() }
    }))
    const index = matches.indexOf(true)
    if (index !== -1) return `res://${batch[index].name}`
  }
}

// A script path as res:// in the project, else from root (the caller's folder, as its other tools
// take paths); it must lie inside root.
async function resolveIn(root, project, script) {
  const found = await realpath(script.startsWith("res://") ? path.join(project, script.slice(6)) : path.resolve(root, script)).catch(() => undefined)
  if (!found) throw new Error(`There is no script ${script}: give its path from your folder, or res:// in the project`)
  if (!inside(root, found)) throw new Error(`The script ${script} is outside your folder (${root})`)
  return found
}

function notInstalled(requester) {
  return requester === "coder"
    ? `Godot is not installed for NurelCode. ${OWN_GODOT} Send main an urgent workflow_message that this task needs Godot; main asks the user to run nurelcode plugin add godot.`
    : `Godot is not installed for NurelCode. ${OWN_GODOT} Ask the user to run nurelcode plugin add godot (a download of about 180 MB, no root); its tools come back once NurelCode reloads.`
}

// Why a run ended without passing, for its note: a time limit, a cancel, a signal, processes left
// behind or a failing exit code; undefined when it passed. last is what the run was last doing, as
// far as it said (runner.gd's last mark: "running: PATH NAME").
// A signal NurelCode did not send is reported with that signal alone, except SIGABRT: Godot
// aborted, which Godot 4.7 does without a script error on, for one, a typed variable whose object
// was already freed (a double free). On macOS every abort opens a "Godot quit unexpectedly"
// dialog, so that note sends the agent to the code rather than to another run.
function runNote(ran, what, last) {
  if (ran.logFull) return `Godot's ${what} printed more than ${LOG_BYTES / 1024 / 1024} MB to its log, so NurelCode stopped it: print less (not every frame), or only while debugging one thing.`
  if (ran.timedOut) return `Godot's ${what} was stopped at its time limit with its process group; raise timeout_seconds if the project is large.`
  if (ran.aborted) return `The call was cancelled and Godot's ${what} stopped.`
  if (ran.killedBy) return `Godot ended on ${ran.killedBy} during its ${what}${last ? `; last ${last}` : ""}.${ran.killedBy === "SIGABRT" ? " Godot aborted; in GDScript that is often an object freed twice or used after free() (free() inside a loop, or a typed variable whose object was already freed), so look for that in the code it ran. Unchanged, it likely aborts again, and on macOS every abort shows the user a \"Godot quit unexpectedly\" dialog." : ""}`
  if (ran.background) return `Godot exited but left processes running in its process group, which NurelCode stopped.`
  if (!ran.passed) return `Godot's ${what} failed${ran.code === null ? "" : ` (exit code ${ran.code})`}: read errors.`
}

// Why an export failed, with the fix for the usual causes: templates this Godot lacks, a preset that
// asks for threads or extensions, which need templates NurelCode does not install.
function exportNote(ran, output, godot) {
  if (/export template/i.test(output) && /web_(?:dlink_)?(?:debug|release)\.zip|dlink/i.test(output)) return "This preset asks for threads or GDExtension support, whose templates NurelCode does not install: set variant/thread_support=false and variant/extensions_support=false in the Web preset of export_presets.cfg, then export again."
  if (/export template/i.test(output)) return godot.own ? "Godot found no web export template: nurelcode plugin remove godot, then add, fetches them again (ask the user)."
    : `${godot.label} has no web export templates for its version; NurelCode's own Godot has them (the user runs nurelcode plugin add godot).`
  return runNote(ran, "export") ?? "Godot wrote no web build: read errors and output."
}

// Godot's output without color codes, progress lines, its banner and its report of objects a
// script left at exit, which a builder script may.
function clean(text) {
  return String(text ?? "").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").split("\n")
    .filter((line) => !/^\s*\[\s*(?:\d+%|DONE)\s*\]/.test(line) && !/^Godot Engine v\d/.test(line) && !/(?:allocations of type .* were|instances were) leaked at exit/.test(line))
    .join("\n").replace(/\n{3,}/g, "\n\n").trim()
}

function tail(text, length = TAIL) {
  return text.length > length ? `…${text.slice(-length)}` : text
}

// A route end from a report: a marker by name, or a position.
function point(value) {
  return typeof value === "string" ? value : place(value)
}

// A position from a report, as (x, y) or (x, y, z) with two decimals, whatever form it came in.
function place(value) {
  const numbers = Array.isArray(value) ? value : value && typeof value === "object" ? ["x", "y", "z"].filter((key) => key in value).map((key) => value[key]) : [value]
  return `(${numbers.map((number) => Number.isFinite(Number(number)) ? Number(number).toFixed(2) : String(number)).join(", ")})`
}

function inside(root, file) {
  const relative = path.relative(root, file)
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative)
}
