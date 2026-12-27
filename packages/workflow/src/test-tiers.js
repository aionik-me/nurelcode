import { createHash, randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { access, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { builtinModules } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { FINISH_LEVELS } from "./finish.js"
import { nurelFolders } from "./folders.js"

// Risk-based, change-based testing (docs/superpowers/specs/2026-10-17-risk-based-testing.md): a
// project's test commands (.nurel/testing.json, else detected), the tier a diff looks like, and
// what the merge gate runs for a tier. Pure apart from reading the project's files and the record of
// the testing.json contents the user has seen (testingTrust).

export const TIERS = ["T0", "T1", "T2", "T3"]
export const TIER_MEANING = { T0: "docs or config only", T1: "small change", T2: "normal change", T3: "large or risky change" }
export const GATE_RUNS = { T0: "lint and typecheck only (when configured) on a docs-only diff", T1: "the tests the change affects", T2: "the tests the change affects", T3: "the full suite" }
export const RUNS = ["skip", "checks", "affected", "smoke", "full"]
export const SETTINGS_FILE = ".nurel/testing.json"

// What agents read about tests, per tier. The coder lines are in every coder's system prompt and
// the task's own line comes with its assignment; reviewers get theirs the same way.
export const CODER_TIER_GUIDE = {
  T0: "Do not add new tests unless the task asks; run only the existing tests that cover what you changed, if any.",
  T1: "Do not add new tests unless the task asks; run only the existing tests that cover what you changed, if any.",
  T2: "Add or adjust tests only for behaviour you changed; no tests that duplicate existing coverage.",
  T3: "Add tests for new behaviour; finish with workflow_task_test.",
}
export const NEVER_EXTRA_TESTS = "Never write tests just to have tests."
export const REVIEWER_TIER_GUIDE = {
  T0: "Do not request new tests unless risky behaviour is untested.",
  T1: "Do not request new tests unless risky behaviour is untested.",
  T2: "Flag missing tests only for behaviour this change adds or alters.",
  T3: "Flag missing tests only for behaviour this change adds or alters.",
}
// A T0 or T1 review reads the diff, not the checkout: for a small change, reading around it costs
// the reviewer's turn more than the change does. The merge gate still runs what the tier says.
export const REVIEWER_DIFF_ONLY = "Review this small change from workflow_review_diff alone; read another file only to settle a specific doubt the diff raises."

export const DEFAULT_TIERS = { smallFiles: 3, smallLines: 60, largeFiles: 15, largeLines: 600 }
// Documentation, but never markdown a program reads at run time: nothing under source, test, fixture,
// prompt or skill folders, nor the harness's own state. "!" excludes, as in .gitignore.
export const DEFAULT_DOCS = ["**/*.md", "**/*.mdx", "**/*.rst", "**/*.adoc", "docs/**", "doc/**", "**/LICENSE*", "**/CHANGELOG*", "**/AUTHORS*", "**/NOTICE*",
  "**/.gitignore", "**/.gitattributes", "**/.editorconfig", "**/.vscode/**", "**/.idea/**", "**/*.{png,jpg,jpeg,gif,webp,ico,svg}",
  "!**/src/**", "!**/test/**", "!**/tests/**", "!**/__tests__/**", "!**/fixtures/**", "!**/prompts/**", "!**/skills/**", "!**/*.prompt.*", "!.nurel/**"]
// Dependency lockfiles and the test settings themselves change what everything runs against.
export const DEFAULT_RISKY = ["**/auth/**", "**/authn/**", "**/authz/**", "**/security/**", "**/crypto/**", "**/secrets/**", "**/permissions/**",
  "**/migrations/**", "**/migrate/**", "**/schema/**", "**/schema.*", "**/*.sql", "**/payment*/**", "**/billing/**",
  "**/package-lock.json", "**/pnpm-lock.yaml", "**/yarn.lock", "**/bun.lock", "**/bun.lockb", "**/Cargo.lock", "**/go.sum", "**/poetry.lock", "**/uv.lock", SETTINGS_FILE]

// The test commands a task freezes and its gate runs.
export const COMMANDS = ["full", "affected", "smoke", "lint", "typecheck"]
const KEYS = ["setup", ...COMMANDS, "serve", "risky", "docs", "tiers", "artifacts", "overlays", "probe", "motion", "assets", "challenges", "finish"]
// A motion spec is a small reviewed JSON file (readMotionSpec); a bigger one is not a spec.
export const MOTION_SPEC_BYTES = 256 * 1024
// The package.json scripts that may serve the app for a reviewer's screenshot, in this order: a
// build-free dev server first; preview and production starts usually need a build.
const SERVE_SCRIPTS = ["dev", "start", "serve"]
// A script that runs Vite's dev server (vite, vite dev, vite serve, npx vite --open), not vite build
// or vite preview. Vite does not read PORT, so it gets the port as flags.
const VITE = /(?:^|[\s;&|])(?:\S*\/)?vite(?=$|\s+(?:dev|serve)(?:\s|$)|\s+-)/
// next dev and next start, which read PORT but listen on every address unless given a host; and
// webpack's dev server (webpack serve, webpack-dev-server), which reads neither PORT nor HOST.
const NEXT = /(?:^|[\s;&|])(?:\S*\/)?next\s+(?:dev|start)(?=\s|$)/
const WEBPACK = /(?:^|[\s;&|])(?:\S*\/)?(?:webpack\s+serve|webpack-dev-server)(?=\s|$)/
const PLACEHOLDERS = ["files", "tests", "packages", "base"]
// Only prose may outweigh a risky path; a config file or image there is still risky.
const MARKDOWN = /\.(?:md|mdx|markdown|rst|adoc|txt)$/i
// Past these bounds the selection of related tests is incomplete, and the gate runs smoke or full.
const MAX_PATHS = 400
const MAX_TEST_FILES = 5000
const MAX_READS = 20000
const MAX_DEPTH = 12
const SCRIPT = /\.(?:[cm]?[jt]sx?|py)$/
const READ_CONCURRENCY = 32
// Test data a test reads by its path rather than an import (fixtures, golden files, snapshots, Jest's
// manual mocks): only a test that imports one shows it is covered, never a test named like it.
const FIXTURE = /(?:^|\/)(?:fixtures|__fixtures__|testdata|test-data|__snapshots__|__mocks__)\/|\.snap$/
// Test configuration: what every test runs under (runner and compiler settings, shared pytest
// fixtures, package scripts and dependencies), so a change to it runs the full suite.
export const TEST_CONFIG = ["**/test/journey.json", "**/conftest.py", "**/pytest.ini", "**/tox.ini", "**/setup.cfg", "**/pyproject.toml", "**/jest.config.*", "**/jest.setup.*",
  "**/vitest.config.*", "**/vitest.workspace.*", "**/vitest.setup.*", "**/vite.config.*", "**/babel.config.*", "**/.babelrc*", "**/.mocharc*", "**/karma.conf.*",
  "**/playwright.config.*", "**/.nycrc*", "**/tsconfig*.json", "**/jsconfig*.json", "**/package.json", "**/package-lock.json", "**/pnpm-lock.yaml", "**/yarn.lock",
  "**/bun.lock", "**/bun.lockb", "**/poetry.lock", "**/uv.lock", "**/requirements*.txt", SETTINGS_FILE]
// Import graphs by tree hash, so the gate and workflow_task_test do not scan the same tree twice.
const graphs = new Map()
const EXTENSIONS = [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx", ".json"]

// The project's settings with where each command came from. Explicit settings beat detection:
// .nurel/testing.json first, then the registry's team.test for full (users set it deliberately), then
// detection for whatever neither sets. null in the file turns a command off (full falls through).
// setup is the project's setup command: the file's (null for none) replaces the registry's
// team.worktreeSetup in this project, running where that would, before the tests in each task
// checkout, under team.setupTimeoutMs. run: { keys, env } names the commands (setup, a test command or
// serve) the caller is about to run: refusal then says why they do not run when one of them comes from
// content of the file the user has not allowed (commandRefusal).
export async function resolveTesting(workspace, { registryTest = null, registrySetup = null, run } = {}) {
  const read = await readSettingsFile(workspace)
  const file = read?.settings
  const detected = await detectTesting(workspace)
  // A suite run in a package folder (cd packages/app && …, npm --prefix packages/app test) has its
  // affected, lint and typecheck commands there: the root alone often has none, and every tier
  // then ran the whole suite.
  const folder = commandFolder(file?.full ?? registryTest ?? "") ?? commandFolder(await rootTestScript(workspace))
  const inside = folder && await detectTesting(path.join(workspace, folder))
  const detection = (key) => detected[key] ? [detected[key], detected.sources[key] ? `detected: ${detected.sources[key]}` : null, detected.kinds[key]]
    : key !== "full" && inside?.[key] ? [`cd ${quoteFolder(folder)} && ${inside[key]}`, `detected in ${folder}: ${inside.sources[key]}`, inside.kinds[key]] : [null, null, null]
  const explicit = (key) => Boolean(file && Object.hasOwn(file, key) && (file[key] !== null || key !== "full"))
  const pick = (key) => explicit(key) ? [file[key], SETTINGS_FILE, null]
    : key === "full" && registryTest ? [registryTest, "registry team.test", null] : detection(key)
  const picked = Object.fromEntries(COMMANDS.map((key) => [key, pick(key)]))
  const fullPinned = explicit("full") || Boolean(registryTest)
  const parsedPython = fullPinned && typeof picked.full[0] === "string" ? parsePythonFull(picked.full[0]) : null
  const derivedSource = fullPinned ? `derived from ${picked.full[1]} full` : null
  const commands = Object.fromEntries(await Promise.all(COMMANDS.map(async (key) => [key,
    !parsedPython || !["affected", "lint", "typecheck"].includes(key) || explicit(key) ? picked[key]
      : await derivePythonCompanion(key, picked[key], parsedPython, picked.full[0], derivedSource, workspace)])))
  const resolved = {
    file: file ? path.join(workspace, SETTINGS_FILE) : null, stacks: detected.stacks,
    sources: Object.fromEntries(COMMANDS.map((key) => [key, commands[key][0] === null ? null : commands[key][1]])),
    // Companion commands that depend on full (Python-derived/detected, subdirectory-detected, or empty
    // unpinned slots) so recordTestingChange("full") refreshes them atomically with full.
    fullCompanions: ["affected", "lint", "typecheck"].filter((key) => !explicit(key)
      && (commands[key][0] === null || commands[key][2] === "python" || commands[key][1]?.startsWith("detected in "))),
    settings: { version: 1, ...Object.fromEntries(COMMANDS.map((key) => [key, commands[key][0]])),
      risky: file?.risky ?? DEFAULT_RISKY, docs: file?.docs ?? DEFAULT_DOCS, tiers: { ...DEFAULT_TIERS, ...file?.tiers } },
    // Not a gate setting: tasks do not freeze it, so it stays out of settings.
    serve: await serveFrom(file, workspace),
    // Frozen as the task's setup (team.setup), never with the test settings.
    setup: file && Object.hasOwn(file, "setup") ? { command: file.setup, source: SETTINGS_FILE }
      : { command: registrySetup, source: registrySetup === null ? null : "registry team.worktreeSetup" },
    // The extra paths this project's checkouts may hold, beside team.worktreeArtifacts.
    artifacts: file?.artifacts ?? [],
    // The app's own overlays, hidden in the app view's scene-only screenshots (src/app-shot.js).
    overlays: file?.overlays ?? [],
    // The app's own debug report the view tools evaluate in the page (src/app-view.js).
    probe: file?.probe ?? null,
    // The project's motion spec, a repo file (src/motion.js): views with a scenario judge it, coders' numbers-only checks run it.
    motion: file?.motion ?? null,
    // The project's challenge settings and default obligation (src/challenge.js): a new task freezes
    // them as its own snapshot.team.challenge, never with the test settings.
    challenges: file?.challenges ?? null,
  }
  const refusal = run && await commandRefusal(workspace, read, run.keys.map((key) => [key, key === "setup" ? resolved.setup : key === "serve" ? resolved.serve
    : { command: resolved.settings[key], source: resolved.sources[key] }]), run.env)
  return refusal ? { ...resolved, refusal } : resolved
}

/**
 * The command that serves the app for a reviewer's screenshot (workflow_review_view), with where it
 * came from: serve in the workspace's .nurel/testing.json first (null turns it off), else the dev,
 * start or serve script of the package.json in `checkout` (the candidate under review). A root
 * index.html with direct sibling scripts, styles and images can use staticIndex without a command. A command runs in
 * the foreground of the review checkout with PORT set to a free local port, which it listens on, or
 * else on one port of its own (src/serve-checkout.js). Resolves { command, source }, both null when
 * there is none, with the setting's port and listener when serve is an object (requireServeEntry), and
 * refusal when it comes from content of the file the user has not allowed (commandRefusal): then it
 * must not run.
 */
export async function resolveServe(workspace, { checkout = workspace, env = process.env } = {}) {
  const read = await readSettingsFile(workspace)
  const serve = await serveFrom(read?.settings, checkout)
  const refusal = await commandRefusal(workspace, read, [["serve", serve]], env)
  return refusal ? { ...serve, refusal } : serve
}

/**
 * The motion pointer a checkout or a commit carries (.nurel/testing.json motion; design/motion-evidence.md
 * §5.1): the one decision of which spec a view, a review, a reviewer's view or a coder's check judges.
 * source is { checkout } (the workspace, a review checkout or a task's worktree) or { workspace, commit }.
 * The source's own testing.json decides, so a candidate that moves, turns off or adds the pointer is
 * judged by its own; only a source that holds none (a project that keeps testing.json untracked) uses
 * the workspace's. Resolves { pointer: path | null, from: "source" | "workspace" } or { error }.
 */
export async function motionPointer(workspace, source) {
  const own = await settingsAt(source)
  if (own.error) return { error: own.error }
  if (own.settings) return { pointer: own.settings.motion ?? null, from: "source" }
  const shared = await readSettings(workspace).then((settings) => ({ settings }), (error) => ({ error: error.message }))
  return shared.error ? { error: shared.error } : { pointer: shared.settings?.motion ?? null, from: "workspace" }
}

/**
 * The testing.json a commit holds, so a pointer read at a task's base follows that base, never a
 * later working edit; a commit that holds none (a project that keeps testing.json untracked) uses the
 * workspace's, as motionPointer decides. Undefined when neither has one; throws when it cannot be read.
 */
export async function settingsAtCommit(workspace, commit) {
  const own = await settingsAt({ workspace, commit })
  if (own.error) throw new Error(own.error)
  return own.settings ?? readSettings(workspace)
}

// A source's own testing.json: { settings }, {} when it holds none, or { error } when it cannot be read.
async function settingsAt(source) {
  if (source.commit === undefined) return readSettings(source.checkout).then((settings) => settings ? { settings } : {}, (error) => ({ error: error.message }))
  const { runGit } = await import("./team-worktree.js")
  const bytes = await runGit(source.workspace, ["show", `${source.commit}:${SETTINGS_FILE}`]).catch(() => undefined)
  if (!bytes) return {}
  const where = `${SETTINGS_FILE} at ${source.commit.slice(0, 10)}`
  return Promise.resolve(bytes.toString("utf8")).then(JSON.parse).then((value) => ({ settings: requireSettings(value, where) }), (error) => ({ error: error.message.slice(0, 300) }))
}

/**
 * The motion spec a pointer names (.nurel/testing.json motion, a repo path; design/motion-evidence.md
 * §5.2), read and validated once: the one reader of every caller, the views and the reviewer's view
 * (src/app-shot.js), the coder's check (src/team-task-motion.js) and review (src/motion-review.js),
 * at the pointer motionPointer decides. source is { checkout } (a directory: the workspace, a review checkout or a task's worktree; a link
 * out of it is refused) or { workspace, commit } (the commit's blob, through git). The kernel
 * (src/motion.js validateMotionSpec) loads only here. Resolves { file, status, ... }, which each
 * caller words for its reader:
 * - "ok": spec (normalised) and sha256 (of the text as written, so no record outlives its spec);
 * - "absent": no such file (in the checkout, or at the commit);
 * - "outside": the path leads out of the checkout; "not-a-file"; "too-large": bytes past MOTION_SPEC_BYTES;
 * - "not-json": detail (the parser's message); "invalid": errors (validateMotionSpec's, each actionable).
 */
export async function readMotionSpec(pointer, source) {
  const read = await specText(pointer, source)
  if (read.status) return { file: pointer, ...read }
  const parsed = await Promise.resolve(read.text).then(JSON.parse).then((json) => ({ json }), (error) => ({ error: error.message }))
  if (parsed.error) return { file: pointer, status: "not-json", detail: parsed.error }
  const { validateMotionSpec } = await import("./motion.js")
  const checked = validateMotionSpec(parsed.json)
  if (!checked.ok) return { file: pointer, status: "invalid", errors: checked.errors }
  return { file: pointer, status: "ok", spec: checked.spec, sha256: createHash("sha256").update(read.text).digest("hex") }
}

// The spec's text from a checkout or a commit: { text } or { status, bytes? }.
async function specText(pointer, source) {
  if (source.commit !== undefined) {
    const { runGit } = await import("./team-worktree.js")
    const bytes = await runGit(source.workspace, ["show", `${source.commit}:${pointer}`]).catch(() => undefined)
    if (!bytes) return { status: "absent" }
    return bytes.length > MOTION_SPEC_BYTES ? { status: "too-large", bytes: bytes.length } : { text: bytes.toString("utf8") }
  }
  const root = await realpath(source.checkout)
  const real = await realpath(path.join(root, pointer)).catch((error) => ["ENOENT", "ENOTDIR"].includes(error.code) ? undefined : Promise.reject(error))
  if (!real) return { status: "absent" }
  const relative = path.relative(root, real)
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return { status: "outside" }
  const info = await stat(real)
  if (!info.isFile()) return { status: "not-a-file" }
  if (info.size > MOTION_SPEC_BYTES) return { status: "too-large", bytes: info.size }
  return { text: await readFile(real, "utf8") }
}

async function serveFrom(file, checkout) {
  if (file && Object.hasOwn(file, "serve")) return serveEntry(file.serve) ? { ...file.serve, source: SETTINGS_FILE } : { command: file.serve, source: SETTINGS_FILE }
  const pkg = await readFile(path.join(checkout, "package.json"), "utf8").then(JSON.parse).catch(() => undefined)
  const scripts = pkg?.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {}
  const script = SERVE_SCRIPTS.find((name) => typeof scripts[name] === "string" && scripts[name].trim())
  if (!script) {
    const index = await lstat(path.join(checkout, "index.html")).catch(() => undefined)
    return index?.isFile() && index.nlink === 1
      ? { command: null, source: "detected: index.html", staticIndex: true }
      : { command: null, source: null }
  }
  const manager = await packageManager(checkout)
  const text = scripts[script].trim()
  const flags = VITE.test(text) ? " --port $PORT --strictPort --host 127.0.0.1" : NEXT.test(text) ? " -H 127.0.0.1" : WEBPACK.test(text) ? " --host 127.0.0.1 --port $PORT" : ""
  // npm passes a script's arguments only after --; pnpm, yarn and bun take them directly.
  return { command: `${manager} run ${script}${flags && manager === "npm" ? " --" : ""}${flags}`, source: `detected: package.json scripts.${script}` }
}

// The tier a candidate's diff looks like. changes: [{ path, added, deleted }] from git diff --numstat.
export function classifyDiff(changes, settings) {
  const files = changes.length
  const lines = changes.reduce((sum, change) => sum + change.added + change.deleted, 0)
  const docs = (file) => matchesAny(file, settings.docs)
  // A README inside a risky folder is still documentation.
  const risky = changes.map((change) => change.path).filter((file) => matchesAny(file, settings.risky) && !(docs(file) && MARKDOWN.test(file)))
  const limits = settings.tiers
  const facts = { files, lines, risky: risky.slice(0, 20) }
  if (!files) return { tier: "T0", ...facts, reasons: ["no file changes"] }
  if (!risky.length && changes.every((change) => docs(change.path))) return { tier: "T0", ...facts, reasons: [`docs or config only (${plural(files, "file")})`] }
  const large = [risky.length && `risky paths: ${shortList(risky)}`, files > limits.largeFiles && `${files} files (over ${limits.largeFiles})`,
    lines > limits.largeLines && `${lines} lines (over ${limits.largeLines})`].filter(Boolean)
  if (large.length) return { tier: "T3", ...facts, reasons: large }
  if (files <= limits.smallFiles && lines <= limits.smallLines) return { tier: "T1", ...facts, reasons: [`${plural(files, "file")}, ${plural(lines, "line")}: small`] }
  return { tier: "T2", ...facts, reasons: [`${plural(files, "file")}, ${plural(lines, "line")}`] }
}

// A tier for a task main started without one, from its declared paths and the brief's length.
export function suggestTier({ paths, prompt }, settings) {
  const declared = paths ?? []
  const limits = settings.tiers
  if (declared.length && declared.every((pattern) => matchesAny(pattern, settings.docs))) return { tier: "T0", reasons: ["every declared path is docs or config"] }
  const risky = declared.filter((pattern) => matchesAny(pattern, settings.risky))
  const large = [risky.length && `declared paths in risky areas: ${shortList(risky)}`, declared.length > limits.largeFiles && `${declared.length} declared paths`,
    prompt.length > 8000 && "a long brief"].filter(Boolean)
  if (large.length) return { tier: "T3", reasons: large }
  if (!declared.length) return { tier: "T2", reasons: ["no declared paths, so the scope is open"] }
  if (declared.length <= limits.smallFiles && !declared.some((pattern) => pattern.includes("**")) && prompt.length <= 1500)
    return { tier: "T1", reasons: [`${plural(declared.length, "narrow declared path")} and a short brief`] }
  return { tier: "T2", reasons: [`${plural(declared.length, "declared path")}`] }
}

// The tier the gate runs at: main's tier, but never below what the diff needs. T0 holds only for a
// docs-only diff (anything else runs at least T1), and a T3 diff runs T3 unless main waived it.
// Main can always go higher; T1 against T2 is advice, since both run the affected tests.
export function gateLevel(tier, diffTier, waiver) {
  const floor = diffTier === "T3" && !waiver ? "T3" : diffTier === "T0" ? "T0" : "T1"
  return TIERS[Math.max(TIERS.indexOf(tier), TIERS.indexOf(floor))]
}

// A waiver holds only for the diff main waived: a diff that grows past its files or lines needs a new one.
export function waiverCovers(waiver, diff) {
  return Boolean(waiver) && Number.isSafeInteger(waiver.files) && Number.isSafeInteger(waiver.lines) && diff.files <= waiver.files && diff.lines <= waiver.lines
}

// What the gate (and a coder's workflow_task_test) runs on this diff. waiver is main's explicit
// permission to run below a T3 diff. related comes from relatedTests when the affected command lists
// files or tests, tree lists the candidate's files: a selection that cannot be shown complete runs
// the smoke tests or the full suite, never nothing.
export function testPlan(settings, { tier, waiver, diff, changes, related, tree = [], base }) {
  const waived = diff.tier === "T3" && tier !== "T3" && waiverCovers(waiver, diff) ? { by: waiver.by, reason: waiver.reason, files: waiver.files, lines: waiver.lines } : undefined
  const level = gateLevel(tier, diff.tier, waived)
  const why = level !== tier ? `the diff looks ${diff.tier} (${diff.reasons.join("; ")}), so the gate runs ${level}: ` : waived ? `main waived the ${diff.tier} diff (${waived.reason}): ` : ""
  const plan = (run, reason, inputs) => {
    const value = { tier, level, run, ...(waived ? { waived } : {}), ...(inputs ? { inputs } : {}),
      diff: { tier: diff.tier, files: diff.files, lines: diff.lines, risky: diff.risky, reasons: diff.reasons } }
    return { ...value, command: planCommand(settings, value), reason: `${tier}: ${why}${reason}` }
  }
  const fallback = (missing) => settings.smoke ? plan("smoke", `${missing}, so the smoke tests`) : plan("full", `${missing}, so the full suite`)
  if (level === "T3") return plan("full", "the full suite")
  if (level === "T0") return settings.lint || settings.typecheck ? plan("checks", "lint and typecheck only") : plan("skip", "skipped: docs-only")
  const config = changes.map((change) => change.path).filter((file) => matchesAny(file, TEST_CONFIG))
  if (config.length) return plan("full", `the test configuration changed (${shortList(config, 3)}), so the full suite`)
  if (!settings.affected) return plan("full", "no affected command is configured, so the full suite")
  const used = PLACEHOLDERS.filter((name) => name !== "base" && settings.affected.includes(`{${name}}`))
  if (!used.length) return plan("affected", "the tests the project's affected command selects", { files: [], tests: [], packages: [], base })
  const selection = related ?? { tests: [], complete: false, reason: "related tests were not looked up" }
  if (used.some((name) => name !== "packages") && !selection.complete) return fallback(selection.reason)
  const present = new Set(tree)
  const code = changes.map((change) => change.path).filter((file) => !matchesAny(file, settings.docs))
  const goFolders = new Set(tree.filter((file) => file.endsWith(".go")).map((file) => path.posix.dirname(file)))
  const notGo = used.includes("packages") ? code.filter((file) => !file.endsWith(".go") || !goFolders.has(path.posix.dirname(file))) : []
  if (notGo.length) return fallback(`go test of the changed packages cannot cover ${shortList(notGo, 3)}`)
  // A runner treats a test file as related to itself, so {files} carries the related tests too.
  const inputs = { files: [...new Set([...code.filter((file) => present.has(file)), ...selection.tests])].sort(), tests: [...selection.tests].sort(),
    packages: [...new Set(code.filter((file) => file.endsWith(".go")).map((file) => path.posix.dirname(file)).map((folder) => folder === "." ? "." : `./${folder}`))].sort(), base }
  const paths = used.flatMap((name) => inputs[name])
  if (paths.some((file) => file.startsWith("-"))) return fallback("a changed path starts with -")
  if (used.some((name) => inputs[name].length > MAX_PATHS)) return fallback("too many paths to list")
  if (used.some((name) => !inputs[name].length)) return fallback("no test covers the change")
  return plan("affected", `the tests the change affects (${used.map((name) => `${inputs[name].length} ${name}`).join(", ")})`, inputs)
}

// The shell command a plan runs, derived only from the frozen settings and the plan's own inputs;
// the gate's evidence check recomputes it, so no other command can stand for a plan. Paths start
// with ./ so none reads as an option.
export function planCommand(settings, plan) {
  if (plan.run === "skip") return null
  if (plan.run === "checks") {
    const checks = [settings.lint, settings.typecheck].filter(Boolean)
    return checks.length > 1 ? checks.map((command) => `(${command})`).join(" && ") : checks[0] ?? null
  }
  // Paths are the repository's; a command that starts in a package folder gets them relative to it.
  const folder = commandFolder(settings.affected ?? "")
  const shown = (file) => { const local = folder ? path.posix.relative(folder, file) : file; return local.startsWith(".") ? local : `./${local}` }
  if (plan.run === "affected") return settings.affected?.replace(/\{(files|tests|packages|base)\}/g, (_, name) => name === "base" ? quote(plan.inputs?.base ?? "")
    : (plan.inputs?.[name] ?? []).map((file) => quote(name === "packages" ? file : shown(file))).join(" ")) ?? null
  return settings[plan.run] ?? null
}

// A recorded plan must follow from the frozen settings: its level from the tier, the diff tier and a
// waiver (only main waives, only a T3 diff), its run allowed at that level, and its command derived.
export function validPlan(settings, plan) {
  if (!plan || typeof plan !== "object" || !TIERS.includes(plan.tier) || !TIERS.includes(plan.diff?.tier) || !RUNS.includes(plan.run)) return false
  if (plan.waived !== undefined && !(plan.diff.tier === "T3" && plan.tier !== "T3" && plan.waived?.by === "main" && typeof plan.waived.reason === "string" && plan.waived.reason.trim()
    && waiverCovers(plan.waived, plan.diff))) return false
  const level = gateLevel(plan.tier, plan.diff.tier, plan.waived)
  const runs = level === "T3" ? ["full"] : level === "T0" ? [settings.lint || settings.typecheck ? "checks" : "skip"]
    : ["full", ...(settings.affected ? ["affected"] : []), ...(settings.smoke ? ["smoke"] : [])]
  return plan.level === level && runs.includes(plan.run) && (plan.command === null || typeof plan.command === "string") && plan.command === planCommand(settings, plan)
    && (plan.run !== "affected" || PLACEHOLDERS.every((name) => name === "base" ? typeof plan.inputs?.base === "string" : Array.isArray(plan.inputs?.[name])))
}

// The tests that cover a T1/T2 change. A changed test covers itself; another test covers a changed
// file when it is named after it, reaches it through static imports (one reverse walk from the
// changed file over the tree's import graph, up to MAX_DEPTH importers deep), or imports it through a
// local alias. A changed test-named file that other files import (test/test-helpers.js,
// tests/test_utils.py) is a helper too, covered only by the tests that reach it; a fixture is covered
// only by the tests that import it. A changed non-test file with no test of its own, or whose test may
// be an unreadable file or past the depth limit, is uncovered; too many files to map makes the whole
// selection incomplete. key names the tree (its hash) for the graph cache. Dynamic imports are not followed.
export async function relatedTests(changes, treeFiles, read, settings, { key } = {}) {
  const tree = new Set(treeFiles)
  const code = changes.map((change) => change.path).filter((file) => !matchesAny(file, settings.docs))
  const changedTests = code.filter((file) => isTestFile(file) && tree.has(file))
  const tests = treeFiles.filter(isTestFile)
  if (!code.length) return { tests: [], uncovered: [], complete: true }
  if (tests.length > MAX_TEST_FILES) return { tests: changedTests, uncovered: code, complete: false, reason: `too many test files to map (${tests.length})` }
  const graph = await importGraph(treeFiles, read, key)
  if (graph.truncated) return { tests: changedTests, uncovered: code, complete: false, reason: graph.truncated }
  const known = new Set([...treeFiles, ...code])
  const resolved = new Map([...graph.parsed].map(([file, parsed]) => [file, resolveImports(file, parsed, known, graph.dependencies)]))
  const importers = Object.groupBy([...resolved].flatMap(([file, entry]) => entry.local.map((target) => [target, file])), ([target]) => target)
  // A deleted source file still needs a test: the tests that import it now fail.
  const targets = code.filter((file) => !changedTests.includes(file) || importers[file])
  const climb = (frontier, seen, depth) => {
    const next = [...new Set(frontier.flatMap((file) => (importers[file] ?? []).map(([, importer]) => importer)))].filter((file) => !seen.has(file))
    next.forEach((file) => seen.add(file))
    return !next.length ? { seen, deep: false } : depth >= MAX_DEPTH ? { seen, deep: true } : climb(next, seen, depth + 1)
  }
  const unread = [...graph.unread.keys()]
  const covering = targets.map((target) => {
    const reached = climb([target], new Set([target]), 1)
    const stems = FIXTURE.test(target) ? [] : sourceStems(target)
    const found = tests.filter((test) => test !== target && (reached.seen.has(test) || stems.includes(testStem(test)) || resolved.get(test)?.named.some((name) => stems.includes(name))))
    // An unreadable file named like this target's test may be the test that covers it.
    const missed = unread.find((file) => stems.includes(testStem(file)))
    const problem = missed ? `${missed} could not be read (${graph.unread.get(missed)})` : found.length ? undefined
      : reached.deep ? `the importers of ${target} go deeper than ${MAX_DEPTH} levels` : `no test covers ${target}`
    return { target, found, problem }
  })
  const uncovered = covering.filter((entry) => entry.problem)
  return { tests: [...new Set([...changedTests, ...covering.flatMap((entry) => entry.found)])].sort(), uncovered: uncovered.map((entry) => entry.target),
    complete: !uncovered.length, ...(uncovered.length ? { reason: uncovered.length === 1 ? uncovered[0].problem : `${uncovered[0].problem}, and ${uncovered.length - 1} more uncovered` } : {}) }
}

// Every source file's imports and the project's package names, read at most READ_CONCURRENCY at a
// time. A graph read without failures is kept per tree, the newest eight trees.
async function importGraph(treeFiles, read, key) {
  if (key && graphs.has(key)) return graphs.get(key)
  const scripts = treeFiles.filter((file) => SCRIPT.test(file))
  if (scripts.length > MAX_READS) return { parsed: new Map(), unread: new Map(), dependencies: new Set(), truncated: `more than ${MAX_READS} source files to map` }
  const manifests = treeFiles.filter((file) => path.posix.basename(file) === "package.json").slice(0, 200)
  const load = (file) => Promise.resolve().then(() => read(file)).then((text) => ({ file, text: String(text ?? "") }), (error) => ({ file, error: error.message }))
  const batches = async (files) => files.length ? [...await Promise.all(files.slice(0, READ_CONCURRENCY).map(load)), ...await batches(files.slice(READ_CONCURRENCY))] : []
  const loaded = await batches([...new Set([...scripts, ...manifests])])
  const texts = new Map(loaded.filter((entry) => entry.error === undefined).map((entry) => [entry.file, entry.text]))
  const parsedManifests = await Promise.all(manifests.map((file) => Promise.resolve(texts.get(file) ?? "null").then(JSON.parse).catch(() => undefined)))
  const dependencies = new Set(parsedManifests.flatMap((manifest) => ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]
    .flatMap((field) => manifest?.[field] && typeof manifest[field] === "object" ? Object.keys(manifest[field]) : [])))
  const graph = { parsed: new Map(scripts.filter((file) => texts.has(file)).map((file) => [file, parseImports(texts.get(file))])),
    unread: new Map(loaded.filter((entry) => entry.error !== undefined).map((entry) => [entry.file, entry.error])), dependencies }
  if (key && !graph.unread.size) {
    graphs.set(key, graph)
    if (graphs.size > 8) graphs.delete(graphs.keys().next().value)
  }
  return graph
}

/**
 * Why a test command that exited 0 verifiably ran nothing in directory, or undefined when it may have
 * run something. Conservative: only a command made wholly of guards such as `test ! -f FILE || …`
 * (optionally inside bash -c or sh -c '…', joined by ; or new lines) whose every FILE is missing, so
 * each branch was skipped, test runner output that reports zero tests (node --test, Jest, Vitest,
 * pytest, mocha, cargo test, go test), or node --test output whose every test is a file the command
 * names that defines no test. Such a run is never a test pass.
 */
export async function ranNothing(command, result, directory) {
  if (!result?.passed || typeof command !== "string") return undefined
  const guarded = guardedFiles(command)
  const missing = guarded && await Promise.all(guarded.map((file) => access(path.resolve(directory, file)).then(() => false, () => true)))
  if (missing?.every(Boolean)) return `every guarded branch was skipped: ${shortList(guarded)} ${guarded.length === 1 ? "is" : "are"} missing`
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`
  const zero = ZERO_TESTS.find((runner) => runner.zero.test(output) && !runner.some?.test(output))
  if (zero) return `${zero.name} reported no tests`
  // node --test reports a file that defines no test (a helper such as test/test-helpers.js) as one
  // passing test named by its path, in its spec and TAP reporters alike.
  const names = [...output.replace(/\x1b\[[\d;]*m/g, "").matchAll(/^(?:✔ (.+) \([\d.]+m?s\)|ok \d+ - (.+))$/gm)].map((match) => match[1] ?? match[2])
  const folder = path.resolve(directory, commandFolder(command) ?? "")
  const files = names.length && /^[#ℹ] tests [1-9]/m.test(output) && await Promise.all(names.map((name) => command.includes(name) && stat(path.resolve(folder, name)).then((info) => info.isFile(), () => false)))
  return files && files.every(Boolean) ? `node --test ran only files that define no test: ${shortList(names)}` : undefined
}

// The FILE of each `test ! -f FILE || …` guard a command is made of, or undefined when any part of it
// is something else; plain relative paths only.
function guardedFiles(command) {
  const wrapped = /^\s*(?:bash|sh)\s+-c\s+(?:'([^']*)'|"([^"$`\\]*)")\s*$/.exec(command)
  const parts = (wrapped ? wrapped[1] ?? wrapped[2] : command).split(/[;\n]/).map((part) => part.trim()).filter(Boolean)
  const files = parts.map((part) => /^(?:test\s+!\s+-[ef]\s+([\w./-]+)|\[\s+!\s+-[ef]\s+([\w./-]+)\s+\])\s*\|\|\s*[^|&]+$/.exec(part)).map((match) => match?.[1] ?? match?.[2])
  return parts.length && files.every((file) => file && !file.startsWith("/") && !file.split("/").includes("..")) ? files : undefined
}

const ZERO_TESTS = [
  { name: "node --test", zero: /^[#ℹ] tests 0$/m, some: /^[#ℹ] tests [1-9]/m },
  { name: "Jest", zero: /No tests found/ },
  { name: "Vitest", zero: /No test files found/ },
  { name: "pytest", zero: /\bno tests ran\b|\bcollected 0 items\b/ },
  { name: "mocha", zero: /^\s*0 passing\b/m, some: /^\s*[1-9]\d* passing\b/m },
  { name: "cargo test", zero: /^running 0 tests$/m, some: /^running [1-9]\d* tests?$/m },
  { name: "go test", zero: /\[no test files\]/, some: /^(?:ok|FAIL|---)\s/m },
]

// node --test, Jest/Vitest, pytest and Go naming conventions.
export function isTestFile(file) {
  const name = path.posix.basename(file)
  return /[._-](?:test|spec)\.[cm]?[jt]sx?$/.test(name) || /^test[-_].+\.(?:[cm]?[jt]sx?|py)$/.test(name) || /_test\.(?:py|go)$/.test(name)
    || /(?:^|\/)__tests__\/.+\.[cm]?[jt]sx?$/.test(file)
}

// git diff --numstat -z --no-renames output; binary files count as changed files without lines.
export function parseNumstat(bytes) {
  return bytes.toString("utf8").split("\0").filter(Boolean).map((line) => {
    const [added, deleted, ...rest] = line.split("\t")
    return { path: rest.join("\t"), added: Number(added) || 0, deleted: Number(deleted) || 0 }
  })
}

// Glob matching for testing.json: ** spans folders, * and ? stay inside one, {a,b} picks one; a
// pattern without a slash matches the name in any folder, and a leading ! excludes, as in .gitignore.
export function matchesAny(file, patterns) {
  return patterns.some((pattern) => !pattern.startsWith("!") && globRegex(pattern).test(file))
    && !patterns.some((pattern) => pattern.startsWith("!") && globRegex(pattern.slice(1)).test(file))
}

const globs = new Map()
const WILD = { "*": "[^/]*", "?": "[^/]" }
function globRegex(pattern) {
  if (globs.has(pattern)) return globs.get(pattern)
  const source = pattern.includes("/") ? pattern.replace(/^\.?\//, "") : `**/${pattern}`
  const literal = (text) => text.replace(/[*?]|[.+^$()|[\]\\{}]/g, (token) => WILD[token] ?? `\\${token}`)
  const body = source.replace(/\*\*\/|\/\*\*$|\*\*|[*?]|\{([^{}]*)\}|[.+^$()|[\]\\{}]/g, (token, choices) => token === "**/" ? "(?:.*/)?" : token === "/**" ? "(?:/.*)?"
    : token === "**" ? ".*" : WILD[token] ?? (choices !== undefined ? `(?:${choices.split(",").map(literal).join("|")})` : `\\${token}`))
  globs.set(pattern, new RegExp(`^${body}$`))
  return globs.get(pattern)
}

// Writes a starter .nurel/testing.json from what was detected; never overwrites one.
export async function initTesting(workspace, options) {
  const resolved = await resolveTesting(workspace, options)
  const file = path.join(workspace, SETTINGS_FILE)
  if (resolved.file) throw new Error(`${file} already exists; edit it or delete it first`)
  const settings = resolved.settings
  await mkdir(path.dirname(file), { recursive: true })
  // A serve command is written only when one was detected: null would turn detection off.
  const text = `${JSON.stringify({ ...Object.fromEntries(COMMANDS.map((key) => [key, settings[key]])), ...(resolved.serve.command ? { serve: resolved.serve.command } : {}),
    risky: settings.risky, docs: settings.docs, tiers: settings.tiers }, null, 2)}\n`
  await writeFile(file, text, { flag: "wx" })
  await trustTesting(workspace, createHash("sha256").update(text).digest("hex"), options?.env)
  return { file, resolved }
}

// What nurelcode testing show prints.
export function formatTesting(resolved, workspace) {
  const settings = resolved.settings
  const limits = settings.tiers
  const command = (key) => settings[key] ? `${settings[key]}  (${resolved.sources[key]})` : "none"
  const checks = settings.lint || settings.typecheck ? [settings.lint, settings.typecheck].filter(Boolean).join(" && ") : "nothing (skipped: docs-only)"
  const affected = settings.affected ? `affected: ${settings.affected}` : `full: ${settings.full ?? "none"} (no affected command)`
  return [`Testing for ${workspace}`,
    `Settings: ${resolved.file ?? `no ${SETTINGS_FILE} (nurelcode testing init writes one)`}; then the registry's team.test for full; detection fills in the rest`,
    `Detected: ${resolved.stacks.length ? resolved.stacks.join(", ") : "nothing"}`, "",
    `  ${"setup".padEnd(10)} ${resolved.setup?.command ? `${resolved.setup.command}  (${resolved.setup.source})` : `none${resolved.setup?.source ? ` (turned off in ${resolved.setup.source})` : ""}`}  (runs before the tests in each task checkout; ${SETTINGS_FILE}'s replaces team.worktreeSetup)`,
    ...COMMANDS.map((key) => `  ${key.padEnd(10)} ${command(key)}`),
    resolved.serve?.staticIndex ? "  serve      Loopback preview of index.html and directly linked sibling scripts, styles and images"
      : `  ${"serve".padEnd(10)} ${resolved.serve?.command ? `${resolved.serve.command}  (${resolved.serve.source})` : `none${resolved.serve?.source ? ` (turned off in ${resolved.serve.source})` : ""}`}  (serves the candidate on ${resolved.serve?.port ? `port ${resolved.serve.port}` : "$PORT"} for review screenshots${resolved.serve?.listener === "any" ? ", whichever program listens there once it started" : ""})`,
    ...resolved.artifacts?.length ? [`  ${"artifacts".padEnd(10)} ${resolved.artifacts.join(", ")}  (extra paths a checkout may hold, beside team.worktreeArtifacts)`] : [],
    ...resolved.overlays?.length ? [`  ${"overlays".padEnd(10)} ${resolved.overlays.join(", ")}  (the app's overlays, hidden in scene-only screenshots)`] : [],
    ...resolved.probe ? [`  ${"probe".padEnd(10)} ${resolved.probe}  (evaluated in the page; screenshots attach its JSON)`] : [],
    ...resolved.motion ? [`  ${"motion".padEnd(10)} ${resolved.motion}  (the motion spec; workflow_task_test runs its scenarios, numbers only)`] : [],
    ...resolved.challenges ? [`  ${"challenges".padEnd(10)} ${JSON.stringify(resolved.challenges).slice(0, 300)}  (derivation challenges: ${resolved.challenges.subjects?.length ? "new tasks are obligated" : "interpreters and ceilings"})`] : [], "",
    "Tiers (main assigns one per task; the diff is checked against it):",
    ...[["T0 docs or config only", checks], [`T1 at most ${limits.smallFiles} files and ${limits.smallLines} lines`, affected], ["T2 everything else", affected],
      [`T3 over ${limits.largeFiles} files or ${limits.largeLines} lines, or a risky path`, `full: ${settings.full ?? "none"}`]].map(([tier, runs]) => `  ${tier.padEnd(46)} -> ${runs}`),
    ...(/\{(?:files|tests|packages)\}/.test(settings.affected ?? "")
      ? [`  When the affected tests cannot be shown to cover a T1/T2 change: ${settings.smoke ? `smoke: ${settings.smoke}` : `full: ${settings.full ?? "none"}`}`] : []),
    "Floors: the gate never runs less than the diff needs. T0 holds only for a docs-only diff; any other diff runs at least T1. A T3 diff runs the full suite unless main waives it with workflow_task_tier (waive: true and a reason), which task status shows.",
    `Risky paths: ${settings.risky.join(", ")}`, `Docs paths: ${settings.docs.join(", ")}`, "",
    "Placeholders in affected: {files} changed files and their related tests, {tests} changed and related test files, {packages} Go packages, {base} the base commit.",
    `Tasks freeze these settings when they start. Share them with the project: git add -f ${SETTINGS_FILE}`, ""].join("\n")
}

/**
 * Sets one key of the project's .nurel/testing.json (undefined removes it), checked as a read checks
 * the whole file, and replaces the file atomically; check: true only validates. Resolves the
 * settings written. Used for the project settings main sets and the user undoes (src/setting-proposals.js).
 */
export async function setTestingKey(workspace, key, value, { check = false, env = process.env } = {}) {
  const file = path.join(workspace, SETTINGS_FILE)
  const previous = await readSettingsFile(workspace)
  const next = await requireChallenges(await requireArtifacts(requireSettings(Object.fromEntries(Object.entries({ ...previous?.settings, [key]: value }).filter(([, item]) => item !== undefined)), file), file), file)
  if (check) return next
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${randomUUID()}.tmp`
  const text = `${JSON.stringify(next, null, 2)}\n`
  await writeFile(temporary, text, { flag: "wx" })
    .then(() => rename(temporary, file))
    .catch(async (error) => { await rm(temporary, { force: true }); throw error })
  // Carry forward only the trust of the exact bytes we edited. A change to
  // one setting cannot approve an unrelated command supplied by the project.
  if (!previous || !testingCommands(previous.settings).length || await allowed(workspace, previous.hash, env))
    await trustTesting(workspace, createHash("sha256").update(text).digest("hex"), env)
  return next
}

/**
 * Whether the commands the project's .nurel/testing.json runs (setup, the test commands, serve and
 * challenge interpreters) may run: a cloned repository's file runs them in every task checkout, so
 * they wait until the user has seen this content of it (trustTesting), per workspace. A file that runs
 * nothing, or none at all, needs no trust; one that is not JSON runs nothing (readSettings refuses it).
 * Resolves { trusted, commands } with the file's hash when there is one.
 */
export async function testingTrust(workspace, env = process.env) {
  const text = await readFile(path.join(workspace, SETTINGS_FILE), "utf8").catch(() => undefined)
  const settings = text === undefined ? undefined : await Promise.resolve(text).then(JSON.parse).catch(() => undefined)
  if (!settings || typeof settings !== "object") return { trusted: true, commands: [] }
  const commands = testingCommands(settings)
  const hash = createHash("sha256").update(text).digest("hex")
  return { trusted: !commands.length || await allowed(workspace, hash, env), commands, hash }
}

function testingCommands(settings) {
  const serve = typeof settings.serve === "string" ? settings.serve : settings.serve?.command
  return [["setup", settings.setup], ...COMMANDS.map((key) => [key, settings[key]]), ["serve", serve],
    ...Object.entries(settings.challenges?.interpreters ?? {}).map(([extension, prefix]) => [`challenges ${extension}`, prefix])]
    .filter(([, command]) => typeof command === "string" && command.trim()).map(([key, command]) => `${key}: ${command}`)
}

/**
 * The one check before NurelCode runs commands it took from .nurel/testing.json (a gate's adopted test
 * commands, a review screenshot's or motion check's serve, a council sandbox's setup): why they must not
 * run, or undefined when none of them came from the file or the user has allowed the content they were
 * read from (read: readSettingsFile's, whose hash names that content, so a file changed since is judged
 * as it was read). commands: [[key, { command, source }]]. Nobody is asked here, so a headless run gets
 * the refusal and says it; the user allows the file with nurelcode testing trust.
 */
async function commandRefusal(workspace, read, commands, env = process.env) {
  const fromFile = (source) => source === SETTINGS_FILE || source === `derived from ${SETTINGS_FILE} full`
  const own = commands.filter(([, entry]) => fromFile(entry?.source) && typeof entry.command === "string" && entry.command.trim())
  if (!own.length || await allowed(workspace, read.hash, env)) return undefined
  return `${SETTINGS_FILE} in ${workspace} has commands the user has not allowed in this version of the file (${own.map(([key, entry]) => `${key}: ${entry.command}`).join("; ").slice(0, 600)}), so NurelCode runs none of them. The user allows them by running nurelcode testing trust in the project (it shows them first and asks), or when NurelCode asks as main starts its next task; an agent cannot allow them.`
}

// Whether the user has seen the testing.json whose content has this hash, in this workspace.
async function allowed(workspace, hash, env) {
  const seen = await readFile(trustFile(env), "utf8").then(JSON.parse).catch(() => ({}))
  return Boolean(seen[await realpath(workspace)]?.includes(hash))
}

/** Records that the user has seen the testing.json whose content has this hash (the last 20 per workspace). */
export async function trustTesting(workspace, hash, env = process.env) {
  const file = trustFile(env)
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  // Workspaces that are gone (a test's, a deleted clone) leave the record.
  const seen = Object.fromEntries(Object.entries(await readFile(file, "utf8").then(JSON.parse).catch(() => ({}))).filter(([folder]) => existsSync(folder)))
  const key = await realpath(workspace)
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify({ ...seen, [key]: [...(seen[key] ?? []).filter((item) => item !== hash), hash].slice(-20) }, null, 2)}\n`, { mode: 0o600 })
  await rename(temporary, file)
}

const trustFile = (env) => path.join(nurelFolders(env).state, "testing-trust.json")

/** The project's .nurel/testing.json as written, checked; undefined when it has none. */
export async function readSettings(workspace) {
  return (await readSettingsFile(workspace))?.settings
}

// One read of the file: its checked settings and the hash of the text they came from, which trust is
// checked against (commandRefusal); undefined when it has none.
async function readSettingsFile(workspace) {
  const file = path.join(workspace, SETTINGS_FILE)
  const text = await readFile(file, "utf8").catch((error) => { if (error.code === "ENOENT") return undefined; throw error })
  if (text === undefined) return undefined
  const settings = await requireChallenges(await requireArtifacts(requireSettings(await Promise.resolve(text).then(JSON.parse).catch((error) => { throw new Error(`${file} is not valid JSON: ${error.message}`) }), file), file), file)
  return { settings, hash: createHash("sha256").update(text).digest("hex") }
}

// challenges are checked by the challenge kernel, loaded only for a file that sets them.
async function requireChallenges(settings, file) {
  if (settings.challenges === undefined) return settings
  const { validateChallengeSettings } = await import("./challenge.js")
  validateChallengeSettings(settings.challenges, file)
  return settings
}

// artifacts are checked as team.worktreeArtifacts is, by the team's checkout code, loaded only for a
// file that lists some.
async function requireArtifacts(settings, file) {
  if (settings.artifacts === undefined) return settings
  const { validateArtifacts } = await import("./team-artifacts.js")
  validateArtifacts(settings.artifacts, `artifacts in ${file}`)
  return settings
}

// A testing.json's value checked against its closed keys, as a read checks it; file names it in errors.
// Review reads the file as a commit holds it this way (src/motion-review.js).
export function requireSettings(value, file) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${file} must hold a JSON object`)
  const unknownKey = Object.keys(value).find((key) => !KEYS.includes(key) && key !== "$schema")
  // Every accepted key, so an agent fixes the file instead of guessing another name.
  if (unknownKey) throw new Error(`Unknown key ${unknownKey} in ${file}; it accepts only ${KEYS.join(", ")} and $schema. setup is the command run before the tests in each task checkout (in place of team.worktreeSetup); full, affected, smoke, lint and typecheck are commands; serve is a command or {"command", "port", "listener"} (listener any lets another program the command starts through a daemon, such as docker compose, listen on its port); risky and docs are glob lists; tiers holds size limits; artifacts lists the extra paths a checkout may hold, beside team.worktreeArtifacts; overlays lists CSS selectors of the app's own overlays, which scene-only screenshots hide; probe is a JavaScript expression the view tools evaluate in the page for the app's own report; motion is the repo path of the project's motion spec; assets is the repo path of the project's asset manifest (default assets/assets.json); challenges holds the derivation challenges' interpreters, ceilings and default obligation; finish is the finish level a new goal starts at (ship, solid or polish).`)
  const badCommand = ["setup", ...COMMANDS, "serve"].find((key) => value[key] !== undefined && value[key] !== null && !(key === "serve" && serveEntry(value.serve)) && !validCommand(value[key]))
  if (badCommand) throw new Error(`${badCommand} in ${file} must be a command of at most 2000 characters, or null${badCommand === "serve" ? `, or {"command": …, "port": …, "listener": …} holding one` : ""}`)
  if (serveEntry(value.serve)) requireServeEntry(value.serve, file)
  const unknown = [...(value.affected ?? "").matchAll(/\{(\w+)\}/g)].map((match) => match[1]).filter((name) => !PLACEHOLDERS.includes(name))
  if (unknown.length) throw new Error(`affected in ${file} uses {${unknown[0]}}; use {files}, {tests}, {packages} or {base}`)
  const badList = ["risky", "docs"].find((key) => value[key] !== undefined && (!Array.isArray(value[key]) || value[key].length > 200
    || value[key].some((pattern) => typeof pattern !== "string" || !pattern.trim() || pattern.length > 200)))
  if (badList) throw new Error(`${badList} in ${file} must be a list of at most 200 globs`)
  // As the view tools take selectors to hide (src/app-view.js): a selector cannot close or open a CSS rule.
  if (value.overlays !== undefined && (!Array.isArray(value.overlays) || value.overlays.length > 20
    || value.overlays.some((selector) => typeof selector !== "string" || !selector.trim() || selector.length > 200 || /[{}\0\r\n]/.test(selector))))
    throw new Error(`overlays in ${file} must be a list of at most 20 CSS selectors (the app's HUD, panels and debug text), each at most 200 characters, without braces or line breaks`)
  if (value.probe !== undefined && value.probe !== null && (typeof value.probe !== "string" || !value.probe.trim() || value.probe.length > 1000))
    throw new Error(`probe in ${file} must be a JavaScript expression of at most 1000 characters that the page evaluates to its report, such as window.__scene?.report(), or null`)
  // A path inside the repository, as each checkout holds it: never absolute, never out of the checkout.
  if (value.motion !== undefined && value.motion !== null && (typeof value.motion !== "string" || !/^[\w.@+-]+(?:\/[\w.@+-]+)*\.json$/.test(value.motion)
    || value.motion.length > 500 || value.motion.split("/").some((part) => part === "." || part === "..")))
    throw new Error(`motion in ${file} must be the repo-relative path of the project's motion spec, a .json file such as test/motion.json (no leading /, no . or .. parts), or null`)
  // The asset manifest (src/assets.js), as each checkout and commit holds it; only main's workflow_asset_plan writes it.
  if (value.assets !== undefined && (typeof value.assets !== "string" || value.assets.length > 500 || !/^(?:[\w@+-][\w.@+-]*\/)*[\w@+-][\w.@+-]*\.json$/.test(value.assets)))
    throw new Error(`assets in ${file} must be the repo-relative path of the project's asset manifest, a .json file such as assets/assets.json (no leading /, no part starting with .); leave it out for assets/assets.json`)
  // The level a new goal starts at (src/finish.js); a goal keeps its own once set.
  if (value.finish !== undefined && !FINISH_LEVELS.includes(value.finish))
    throw new Error(`finish in ${file} must be ${FINISH_LEVELS.join(", ")}: the finish level a new goal starts at; leave it out for solid`)
  const tiers = value.tiers
  if (tiers !== undefined && (!tiers || typeof tiers !== "object" || Array.isArray(tiers) || Object.keys(tiers).some((key) => !Object.hasOwn(DEFAULT_TIERS, key))
    || Object.values(tiers).some((number) => !Number.isSafeInteger(number) || number < 0 || number > 1000000)))
    throw new Error(`tiers in ${file} takes whole numbers for ${Object.keys(DEFAULT_TIERS).join(", ")}`)
  const limits = { ...DEFAULT_TIERS, ...tiers }
  if (limits.smallFiles > limits.largeFiles || limits.smallLines > limits.largeLines) throw new Error(`tiers in ${file}: the small limits must not exceed the large ones`)
  return value
}

// serve as an object: its command, the port the app is served on (given to the command as PORT in
// place of a free one) and whose listener there is looked at (src/serve-checkout.js): own, the
// default, only one of the command's own processes; any also another program's that the command
// starts through a daemon (docker compose up), which no process of the command owns.
function requireServeEntry(serve, file) {
  const unknown = Object.keys(serve).find((key) => !["command", "port", "listener"].includes(key))
  if (unknown) throw new Error(`serve in ${file} takes command, port and listener, not ${unknown}`)
  if (!validCommand(serve.command)) throw new Error(`command in serve in ${file} must be the serve command, of at most 2000 characters`)
  if (serve.port !== undefined && (!Number.isSafeInteger(serve.port) || serve.port < 1 || serve.port > 65535))
    throw new Error(`port in serve in ${file} must be a whole number from 1 to 65535: the port the app is served on, given to the serve command as PORT; leave it out for a free one`)
  if (serve.listener !== undefined && !["own", "any"].includes(serve.listener))
    throw new Error(`listener in serve in ${file} must be own (the default: only a listener of the serve command's own processes is looked at) or any (the listener on its port may be another program's that the serve command starts through a daemon, such as docker compose up)`)
}

function serveEntry(serve) {
  return Boolean(serve) && typeof serve === "object" && !Array.isArray(serve)
}

function validCommand(text) {
  return typeof text === "string" && Boolean(text.trim()) && text.length <= 2000
}

// Common setups: Node (package.json scripts, vitest, jest, node --test), Python (pytest), Rust and
// Go. The first stack that has a command supplies it.
// The folder a command starts in: cd DIR && …, or npm/pnpm --prefix DIR …; undefined otherwise.
export function commandFolder(command) {
  const found = /^\s*cd\s+('[^']+'|"[^"]+"|[^\s;&|'"]+)\s*&&/.exec(command) ?? /^\s*(?:npm|pnpm)\s+--prefix\s+('[^']+'|"[^"]+"|[^\s;&|'"]+)\s/.exec(command)
  const folder = found?.[1].replace(/^['"]|['"]$/g, "").replace(/^\.\//, "").replace(/\/+$/, "")
  return folder && folder !== "." && !path.isAbsolute(folder) && !folder.split("/").includes("..") ? folder : undefined
}

const quoteFolder = (folder) => /^[\w./-]+$/.test(folder) ? folder : quote(folder)

async function rootTestScript(workspace) {
  const pkg = await readFile(path.join(workspace, "package.json"), "utf8").then(JSON.parse).catch(() => undefined)
  return typeof pkg?.scripts?.test === "string" ? pkg.scripts.test : ""
}

// This checkout's nurelcode launcher (bin/nurelcode), which the setup puts on PATH.
const LAUNCHER = fileURLToPath(new URL("../../../bin/nurelcode", import.meta.url))
export const GODOT_TEST_COMMAND = `'${LAUNCHER.replaceAll("'", "'\\''")}' godot test`

async function detectTesting(workspace) {
  const read = (name) => readFile(path.join(workspace, name), "utf8").catch(() => undefined)
  const exists = (name) => access(path.join(workspace, name)).then(() => true, () => false)
  const found = []
  const manifest = await read("package.json")
  const pkg = manifest && await Promise.resolve(manifest).then(JSON.parse).catch(() => undefined)
  if (pkg && typeof pkg === "object") {
    const manager = await packageManager(workspace)
    const run = (script) => `${manager} run ${script}`
    const exec = { npm: "npx", pnpm: "pnpm exec", yarn: "yarn", bun: "bunx" }[manager]
    const scripts = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {}
    const deps = { ...pkg.dependencies, ...pkg.devDependencies }
    const test = typeof scripts.test === "string" && !/no test specified/.test(scripts.test) ? scripts.test : ""
    const runner = deps.vitest || /\bvitest\b/.test(test) ? "vitest" : deps.jest || /\bjest\b/.test(test) ? "jest" : /\bnode\b[^|;&]*\s--test\b/.test(test) ? "node --test" : undefined
    const affected = typeof scripts["test:affected"] === "string" ? [manager === "npm" ? "npm run test:affected -- {base}" : `${run("test:affected")} {base}`, "package.json scripts.test:affected"]
      : runner === "vitest" ? [`${exec} vitest related --run {files}`, "vitest related"]
        : runner === "jest" ? [`${exec} jest --findRelatedTests {files}`, "jest --findRelatedTests"]
          : runner === "node --test" ? ["node --test {tests}", "node --test with related test files"] : [null, null]
    const typecheck = ["typecheck", "type-check"].find((name) => typeof scripts[name] === "string")
    found.push({ kind: "node", stack: `Node.js (package.json, ${manager}${runner ? `, ${runner}` : ""})`,
      full: test ? [manager === "bun" ? "bun run test" : `${manager} test`, "package.json scripts.test"] : [null, null], affected,
      lint: typeof scripts.lint === "string" ? [run("lint"), "package.json scripts.lint"] : [null, null],
      typecheck: typecheck ? [run(typecheck), `package.json scripts.${typecheck}`] : [null, null] })
  }
  const python = (await Promise.all(["pyproject.toml", "setup.cfg", "pytest.ini", "tox.ini", "setup.py"].map(async (name) => [name, await read(name)]))).filter(([, text]) => text !== undefined)
  if (python.length) {
    const text = python.map(([, content]) => content).join("\n")
    const pytest = python.some(([name]) => name === "pytest.ini") || /pytest/.test(text) || await exists("tests") || await exists("test")
    const ruff = /\[tool\.ruff/.test(text) || await exists("ruff.toml") || await exists(".ruff.toml")
    const mypy = /\[(?:tool\.)?mypy/.test(text) || await exists("mypy.ini")
    found.push({ kind: "python", stack: `Python (${python.map(([name]) => name).join(", ")}${pytest ? ", pytest" : ""})`,
      full: pytest ? ["python3 -m pytest -q", "pytest"] : [null, null], affected: pytest ? ["python3 -m pytest -q {tests}", "pytest with related test files"] : [null, null],
      lint: ruff ? ["ruff check .", "ruff settings"] : [null, null], typecheck: mypy ? ["mypy .", "mypy settings"] : [null, null] })
  }
  if (await exists("Cargo.toml")) found.push({ kind: "rust", stack: "Rust (Cargo.toml)", full: ["cargo test", "Cargo.toml"], affected: [null, null], lint: [null, null], typecheck: [null, null] })
  if (await exists("go.mod")) found.push({ kind: "go", stack: "Go (go.mod)", full: ["go test ./...", "go.mod"], affected: ["go test {packages}", "go test of changed packages"], lint: [null, null], typecheck: [null, null] })
  // A Godot project's tests run through NurelCode's own Godot (src/plugins/godot/command.js): no godot is
  // on PATH, and the gate's shell may not have nurelcode there either, so this checkout's launcher runs it.
  const { findProjects } = await import("./plugins/godot/run.js")
  const projects = await findProjects(workspace)
  if (projects.length === 1)
    found.push({ kind: "godot", stack: "Godot (project.godot)", full: [GODOT_TEST_COMMAND, "project.godot, run by nurelcode godot test"], affected: [null, null], lint: [null, null], typecheck: [null, null] })
  // A Godot project's own full test already runs its journey. Web projects
  // opt in by committing the manifest. Preserve an existing detected suite.
  const suite = found.find((entry) => entry.full[0])
  if (await exists("test/journey.json") && !(suite?.kind === "godot" && projects.includes(workspace))) {
    const play = `'${LAUNCHER.replaceAll("'", "'\\''")}' testing play`
    if (suite) suite.full = [`${suite.full[0]} && ${play}`, `${suite.full[1]} and test/journey.json`]
    if (!suite) found.push({ kind: "web", stack: "Browser journey", full: [play, "test/journey.json"], affected: [null, null], lint: [null, null], typecheck: [null, null] })
  }
  const first = (key) => found.find((entry) => entry[key][0] !== null)
  const keys = ["full", "affected", "lint", "typecheck"]
  return { stacks: found.map((entry) => entry.stack), ...Object.fromEntries(keys.map((key) => [key, first(key)?.[key][0] ?? null])), smoke: null,
    sources: Object.fromEntries(keys.map((key) => [key, first(key)?.[key][1] ?? null])),
    kinds: Object.fromEntries(keys.map((key) => [key, first(key)?.kind ?? null])) }
}

const PYTEST_VALUE_FLAGS = new Set(["-k", "-m", "-c", "-o", "-p", "-W", "-n", "-r", "--tb", "--maxfail", "--rootdir",
  "--confcutdir", "--basetemp", "--junitxml", "--junit-prefix", "--cov", "--cov-report", "--cov-config",
  "--timeout", "--durations", "--durations-min", "--log-level", "--log-cli-level", "--asyncio-mode", "--numprocesses", "--dist"])
const WRAPPER_VALUE_FLAGS = new Set(["-n", "--name", "-p", "--prefix", "--python", "--with", "--with-editable",
  "--with-requirements", "--extra", "--group", "--only-group", "--directory", "--project", "--env-file", "-C", "--cwd"])
const PYTHON_WRAPPERS = new Set(["uv", "poetry", "pipenv", "conda"])

// Derives unpinned Python companions from a pinned full command only when their runner environment
// and tool are known; otherwise clears them so T1/T2 falls back to full instead of a mismatched PATH tool.
async function derivePythonCompanion(key, entry, parsed, fullCommand, derivedSource, workspace) {
  if (key === "affected") {
    if (parsed.kind !== "unknown") return parsed.canDeriveAffected ? [`${fullCommand.trim()} {tests}`, derivedSource, "python"] : [null, null, "python"]
    return entry[2] === "python" ? [null, null, "python"] : entry
  }
  if (entry[2] !== "python") return entry
  if (parsed.kind === "bare") return entry
  if (parsed.kind !== "venv") return [null, null, "python"]
  const tool = key === "lint" ? "ruff" : "mypy"
  const args = key === "lint" ? "check ." : "."
  const baseDir = parsed.folder ? path.join(workspace, parsed.folder) : workspace
  const present = await stat(path.resolve(baseDir, parsed.binDir, tool)).then((info) => info.isFile(), () => false)
  if (!present) return [null, null, "python"]
  const binary = parsed.binDir === "/" ? `/${tool}` : `${parsed.binDir}/${tool}`
  return [`${parsed.cdPrefix}${parsed.envPrefix}${/^[\w./-]+$/.test(binary) ? binary : quote(binary)} ${args}`, derivedSource, "python"]
}

function formatEnvAssignment(word) {
  const eq = word.indexOf("=")
  const value = word.slice(eq + 1)
  return `${word.slice(0, eq + 1)}${/^[\w./:-]*$/.test(value) ? value : quote(value)}`
}

function parsePythonFull(command) {
  const cd = /^\s*cd\s+('[^']+'|"[^"]+"|[^\s;&|'"]+)\s*&&\s*([\s\S]+)$/.exec(command)
  if (!cd && /^\s*cd(?:\s|$)/.test(command)) return { kind: "unknown", canDeriveAffected: false }
  const folder = cd ? commandFolder(command) : undefined
  if (cd && !folder) return { kind: "unknown", canDeriveAffected: false }
  const cdPrefix = folder ? `cd ${quoteFolder(folder)} && ` : ""
  const words = splitShellWords(cd ? cd[2] : command)
  if (!words?.length) return { kind: "unknown", canDeriveAffected: false }
  const cmdIndex = words.findIndex((word) => !/^[A-Za-z_]\w*=/.test(word))
  if (cmdIndex < 0) return { kind: "unknown", canDeriveAffected: false }
  const envPrefix = cmdIndex > 0 ? `${words.slice(0, cmdIndex).map(formatEnvAssignment).join(" ")} ` : ""
  const rest = words.slice(cmdIndex)
  const base = path.posix.basename(rest[0])
  if (PYTHON_WRAPPERS.has(base) && rest[1] === "run") {
    const tail = wrapperPytestTail(rest, 2)
    return tail === null ? { kind: "unknown", canDeriveAffected: false } : { kind: "wrapper", folder, cdPrefix, envPrefix, canDeriveAffected: onlyPytestFlags(tail) }
  }
  if (rest[0].includes("/")) {
    const binDir = path.posix.dirname(rest[0])
    const tail = base === "pytest" ? rest.slice(1)
      : /^python(?:\d+(?:\.\d+)*)?$/.test(base) && rest[1] === "-m" && rest[2] === "pytest" ? rest.slice(3) : null
    return tail === null ? { kind: "unknown", canDeriveAffected: false } : { kind: "venv", folder, cdPrefix, envPrefix, binDir, canDeriveAffected: onlyPytestFlags(tail) }
  }
  const tail = pytestTail(rest)
  return tail === null ? { kind: "unknown", canDeriveAffected: false } : { kind: "bare", folder, cdPrefix, envPrefix, canDeriveAffected: onlyPytestFlags(tail) }
}

function onlyPytestFlags(args, index = 0) {
  if (index >= args.length) return true
  const token = args[index]
  if (token === "--" || !token.startsWith("-")) return false
  if (token.includes("=")) return onlyPytestFlags(args, index + 1)
  if (PYTEST_VALUE_FLAGS.has(token)) return index + 1 < args.length && onlyPytestFlags(args, index + 2)
  return onlyPytestFlags(args, index + 1)
}

function pytestTail(words) {
  if (!words.length) return null
  if (words[0] === "pytest") return words.slice(1)
  if (/^python(?:\d+(?:\.\d+)*)?$/.test(words[0]) && words[1] === "-m" && words[2] === "pytest") return words.slice(3)
  return null
}

function wrapperPytestTail(args, index = 0) {
  if (index >= args.length) return null
  const token = args[index]
  if (token === "--") return pytestTail(args.slice(index + 1))
  if (!token.startsWith("-")) return pytestTail(args.slice(index))
  if (token.includes("=")) return wrapperPytestTail(args, index + 1)
  if (WRAPPER_VALUE_FLAGS.has(token)) return index + 1 < args.length ? wrapperPytestTail(args, index + 2) : null
  return wrapperPytestTail(args, index + 1)
}

// Simple shell word split for pinned commands: rejects shell control operators, subshells,
// parameter expansion, escapes and unclosed quotes so compound or dynamic commands fall back safely.
function splitShellWords(text) {
  const step = (index, words) => {
    const start = index + (text.slice(index).match(/^\s*/)?.[0].length ?? 0)
    if (start >= text.length) return words
    const readWord = (pos, value) => {
      if (pos >= text.length || /\s/.test(text[pos])) return { next: pos, value }
      const ch = text[pos]
      if (/[;|&<>()`$\n\r\\]/.test(ch)) return null
      if (ch === "'") {
        const end = text.indexOf("'", pos + 1)
        return end < 0 ? null : readWord(end + 1, value + text.slice(pos + 1, end))
      }
      if (ch === '"') {
        const end = text.indexOf('"', pos + 1)
        const inner = end < 0 ? null : text.slice(pos + 1, end)
        return inner === null || /[`$\n\r\\]/.test(inner) ? null : readWord(end + 1, value + inner)
      }
      const span = text.slice(pos).match(/^[^'"\s;|&<>()`$\n\r\\]+/)
      return span ? readWord(pos + span[0].length, value + span[0]) : null
    }
    const token = readWord(start, "")
    return token ? step(token.next, [...words, token.value]) : null
  }
  return step(0, [])
}

// The package manager a Node project's lockfile names; npm without one.
async function packageManager(directory) {
  const exists = (name) => access(path.join(directory, name)).then(() => true, () => false)
  if (await exists("pnpm-lock.yaml")) return "pnpm"
  if (await exists("yarn.lock")) return "yarn"
  return await exists("bun.lock") || await exists("bun.lockb") ? "bun" : "npm"
}

// A changed source file's names a test or an import would use: src/auth/login.ts is "login", and
// an index or __init__ file also goes by its folder's name.
function sourceStems(file) {
  const name = path.posix.basename(file).replace(/\.[^.]+$/, "")
  const folder = path.posix.basename(path.posix.dirname(file))
  return ["index", "__init__", "mod", "main"].includes(name) && folder !== "." ? [name, folder] : [name]
}

function testStem(file) {
  return path.posix.basename(file).replace(/\.[^.]+$/, "").replace(/[._-](?:test|spec)$/, "").replace(/^test[-_]/, "").replace(/_test$/, "")
}

/**
 * The local files a source file's text statically imports, resolved against the known repository
 * files as test selection resolves them (a challenge's static-reach check walks them, src/challenge-run.js).
 */
export function localImports(file, text, known) {
  return resolveImports(file, parseImports(text), known, new Set()).local
}

// The import specifiers in a file's text: JS/TS import, export … from, require and import() of a
// string literal, and Python import and from … import. Independent of the file's path.
function parseImports(text) {
  const specifiers = [...text.matchAll(/(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'`]([^"'`\n]+)["'`]/g)].map((match) => match[1])
  const froms = [...text.matchAll(/^\s*from\s+(\.*)([\w.]*)\s+import\s+\(?([\w\s,*]+)/gm)].map((match) => ({ dots: match[1].length, module: match[2], names: match[3].split(/[\s,]+/).filter(Boolean) }))
  const plain = [...text.matchAll(/^\s*import\s+([\w.]+(?:\s*,\s*[\w.]+)*)\s*$/gm)].flatMap((match) => match[1].split(/\s*,\s*/)).map((module) => ({ dots: 0, module, names: [] }))
  return { specifiers, python: [...froms, ...plain] }
}

// A file's imports resolved against the known files: local ones (JS/TS relative specifiers with their
// usual extensions and index files; Python relative imports and absolute ones from the root or src/),
// and the names a test may reach through a local alias. A name counts only when it cannot be a package:
// never node: or a builtin, never a bare package name or one the project depends on, and for Python only
// from a module that resolved to a local file.
function resolveImports(file, parsed, known, dependencies) {
  const folder = path.posix.dirname(file)
  const resolve = (base) => [base, base.replace(/\.[cm]?js$/, ".ts"), base.replace(/\.[cm]?js$/, ".tsx"), `${base}.py`, `${base}/__init__.py`,
    ...EXTENSIONS.flatMap((extension) => [`${base}${extension}`, `${base}/index${extension}`])].filter((candidate) => known.has(candidate))
  const scriptLocal = parsed.specifiers.filter((specifier) => specifier.startsWith(".")).flatMap((specifier) => resolve(path.posix.normalize(path.posix.join(folder, specifier))))
  const scriptNamed = parsed.specifiers.filter((specifier) => aliasLike(specifier, dependencies)).flatMap((specifier) => {
    const parts = specifier.split("/").filter(Boolean)
    const name = (parts.at(-1) ?? "").replace(/\.[cm]?[jt]sx?$/, "")
    return name === "index" ? [parts.at(-2)] : [name]
  })
  const python = parsed.python.map((entry) => {
    // An absolute import also resolves beside the importing file, as Python and pytest put its folder on sys.path.
    const roots = entry.dots ? [path.posix.join(folder, ...Array(entry.dots - 1).fill(".."))] : ["", "src", folder]
    const modules = roots.flatMap((root) => entry.module ? resolve(path.posix.join(root, ...entry.module.split(".").filter(Boolean))) : [])
    const names = roots.flatMap((root) => entry.names.flatMap((name) => resolve(path.posix.join(root, ...entry.module.split(".").filter(Boolean), name))))
    return { local: [...modules, ...names], named: entry.dots || modules.length ? [entry.module.split(".").filter(Boolean).at(-1), ...entry.names] : [] }
  })
  return { local: [...new Set([...scriptLocal, ...python.flatMap((entry) => entry.local)])], named: [...scriptNamed, ...python.flatMap((entry) => entry.named)].filter(Boolean) }
}

// A non-relative specifier that may be a local alias (@/lib/x, ~/x, #x, src/lib/x with a base URL),
// not a package: node: and builtins, bare names and the project's dependencies are packages.
function aliasLike(specifier, dependencies) {
  if (specifier.startsWith(".") || specifier.startsWith("node:")) return false
  if (/^(?:@\/|~\/|#)/.test(specifier)) return true
  const parts = specifier.split("/")
  const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]
  return parts.length > (specifier.startsWith("@") ? 2 : 1) && !dependencies.has(name) && !builtinModules.includes(parts[0])
}

const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`
const shortList = (items, limit = 5) => `${items.slice(0, limit).join(", ")}${items.length > limit ? ` and ${items.length - limit} more` : ""}`
