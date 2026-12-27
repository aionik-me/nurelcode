import { SETTINGS_FILE, readSettings, setTestingKey } from "./test-tiers.js"
import { PRODUCTION_FILE } from "./production-risk.js"

// The team settings: how a task's checkout is set up and tested, never keys, endpoints, models or
// permissions. production.* is this project's .nurel/production.json, its production surfaces (the
// production guard, src/production-guard.js), set the same way; who decides production steps
// (production.approval) is the user's alone. testing.* is this project's .nurel/testing.json, whose setup replaces
// team.worktreeSetup here: main sets those at once (workflow_team_propose), never waiting on the user,
// who sees each one in /lessons and may undo it. team.* lives in the user's registry and applies to
// every project, so main never changes it: only the user does, with nurelcode team set, or by
// accepting a proposal main made before project settings applied at once. Each change is recorded in
// the goal ledger (src/goal.js), like lessons, apart from the goal. A library, not a plugin.

// A setup, test command or artifact list names one project's folders, lockfiles and scripts, so main
// naming its team.* form sets this project's: one project's npm --prefix web ci, accepted as
// team.worktreeSetup, failed every task of a fresh project before its coder ran.
const PROJECT_FORM = { "team.worktreeSetup": "testing.setup", "team.test": "testing.full", "team.worktreeArtifacts": "testing.artifacts" }

export const PROPOSABLE = {
  "team.worktreeSetup": { label: "team worktree setup", option: "worktree-setup" },
  "team.worktreeArtifacts": { label: "team worktree artifacts", option: "artifact", list: true },
  "team.test": { label: "team test command", option: "test" },
  "team.setupTimeoutMs": { label: "team setup timeout (ms)", option: "setup-timeout-ms", takes: "a number of milliseconds or default" },
  // How the team winds down for an outage (src/team-pause.js).
  "team.wrapUpMinutes": { label: "team pause wrap-up time (minutes)", option: "wrap-up-minutes", takes: "a number of minutes from 1 to 60, or default" },
  "team.autoPause": { label: "team auto-pause on an outage", option: "auto-pause", takes: "on, off or default" },
  "team.outageMinutes": { label: "team outage minutes before it pauses", option: "outage-minutes", takes: "a number of minutes from 1 to 1440, or default" },
  // The ceiling for a running task's budget (src/team-budget.js): only the user raises it, so main
  // never widens its own authority.
  "team.maxSteps": { label: "team ceiling for a task's steps per turn", option: "max-steps", takes: "a number from 1 to 1000, or default" },
  "team.maxContinuations": { label: "team ceiling for a task's continuations", option: "max-continuations", takes: "a number from 0 to 64, or default" },
  "team.maxTaskMinutes": { label: "team time limit for a new coder task and ceiling for its time window (minutes; default off)", option: "max-task-minutes", takes: "a number of minutes from 1 to 1440, or default (no limit)" },
  // How hard each task profile's coders think and how much room they get (src/task-profiles.js).
  "team.profiles": { label: "team task profiles (effort, budget and output per profile)", option: "task-profile",
    takes: "NAME=effort:LEVEL,budget:N,output:N|room for focused, standard or deep (several separated by ;), NAME=default, or default" },
  "team.stallMinutes": { label: "team minutes without model output or tool activity between its model requests before a coder's turn counts as stalled", option: "stall-minutes", takes: "a number of minutes from 1 to 240, or default" },
  "testing.setup": { label: `project setup (${SETTINGS_FILE})`, key: "setup" },
  "testing.artifacts": { label: `project worktree artifacts (${SETTINGS_FILE})`, key: "artifacts", list: true },
  "testing.full": { label: `project full test command (${SETTINGS_FILE})`, key: "full" },
  "testing.affected": { label: `project affected-tests command (${SETTINGS_FILE})`, key: "affected" },
  "testing.smoke": { label: `project smoke test command (${SETTINGS_FILE})`, key: "smoke" },
  "testing.lint": { label: `project lint command (${SETTINGS_FILE})`, key: "lint" },
  "testing.typecheck": { label: `project typecheck command (${SETTINGS_FILE})`, key: "typecheck" },
  "testing.serve": { label: `project serve command (${SETTINGS_FILE})`, key: "serve" },
  // The app's own overlays (HUD, panels, debug text), hidden in the app view's scene-only screenshots.
  "testing.overlays": { label: `project overlays hidden in scene-only screenshots (${SETTINGS_FILE})`, key: "overlays", list: true, takes: "a list of CSS selectors" },
  // The app's own debug report (bounding boxes, ground distance, clearances), evaluated in the page by the view tools.
  "testing.probe": { label: `project scene probe evaluated in screenshots (${SETTINGS_FILE})`, key: "probe", takes: "a JavaScript expression such as window.__scene?.report()" },
  // The project's motion spec (src/motion.js): coders' workflow_task_test runs its scenarios, numbers only.
  "testing.motion": { label: `project motion spec (${SETTINGS_FILE})`, key: "motion", takes: "the repo path of a .json motion spec, such as test/motion.json" },
  // Where the project's asset manifest lives (src/assets.js); workflow_asset_plan writes it there.
  "testing.assets": { label: `project asset manifest (${SETTINGS_FILE})`, key: "assets", takes: "the repo path of the .json asset manifest, such as assets/assets.json, or default" },
  // The finish level a new goal starts at (src/finish.js); a goal keeps the level it was set with.
  "testing.finish": { label: `project finish level for new goals (${SETTINGS_FILE})`, key: "finish", takes: "ship, solid or polish, or default (solid)" },
  // The derivation challenges (src/challenge.js): interpreter prefixes, resource ceilings, and a default obligation new tasks freeze.
  "testing.challenges": { label: `project derivation challenges (${SETTINGS_FILE})`, key: "challenges", json: true,
    takes: "a JSON object such as {\"interpreters\": {\".ts\": \"node --experimental-strip-types\"}} or {\"subjects\": [\"src/count.js#count\"], \"require\": [\"small\"], \"reason\": \"...\"}" },
  // The project's production surfaces, which the production guard and its watch read.
  "production.hosts": { label: `production hosts (${PRODUCTION_FILE})`, key: "hosts", file: "production", list: true, takes: "a list of host names or addresses, host:port for one service such as a tunnel" },
  "production.urls": { label: `production URLs (${PRODUCTION_FILE})`, key: "urls", file: "production", list: true, takes: "a list of URLs without credentials" },
  "production.paths": { label: `production paths (${PRODUCTION_FILE})`, key: "paths", file: "production", list: true, takes: "a list of live paths on this machine (absolute) or the project's deploy files (relative globs)" },
  "production.services": { label: `production services (${PRODUCTION_FILE})`, key: "services", file: "production", list: true, takes: "a list of service or process names" },
  "production.checks": { label: `production health checks (${PRODUCTION_FILE})`, key: "checks", file: "production", list: true, takes: "a list such as \"api http https://example.com/health 200\" or \"db tcp db.example.com:5432\"" },
  // Who decides a production step: the user sets it (/production, nurelcode production approval), never main.
  "production.approval": { label: `who decides production steps (${PRODUCTION_FILE})`, key: "approval", file: "production", user: true, takes: "main, user, main-or-user, or default (main-or-user)" },
}

// The settings main sets: this project's, apart from those that are the user's alone.
export const PROJECT_SETTINGS = Object.keys(PROPOSABLE).filter((key) => /^(?:testing|production)\./.test(key) && !PROPOSABLE[key].user)
// The project settings the user sets the same way, recorded with undo.
export const USER_SETTINGS = Object.keys(PROPOSABLE).filter((key) => PROPOSABLE[key].user)

/**
 * A project setting main sets, { setting, value }, checked as applying it would check it, or an error
 * that says what to do instead. input: { setting, value, paths } as main gave them (paths for the
 * artifact list); a team.* setup, test command or artifact list is this project's.
 */
export async function projectSetting(workspace, input, { by } = {}) {
  const named = typeof input?.setting === "string" ? input.setting : ""
  const setting = settingTarget(named)
  if (USER_SETTINGS.includes(setting) && by !== "user") throw new Error(`${named} is the user's to set (in /production, or nurelcode production approval MODE): who decides production steps never changes on main's word`)
  if (!PROJECT_SETTINGS.includes(setting) && !USER_SETTINGS.includes(setting)) throw new Error(Object.hasOwn(PROPOSABLE, named)
    ? `${named} applies to every project, so main cannot change it from a project. If it blocks the work, tell the user what failed without it; they set it with nurelcode team set --${PROPOSABLE[named].option}.`
    : `${named || "That setting"} cannot be set. Main sets only this project's ${PROJECT_SETTINGS.join(", ")}; keys, endpoints, models and permissions are the user's to change.`)
  const entry = PROPOSABLE[setting]
  const value = entry.list ? input.paths ?? input.value : input.value
  if (entry.list && (!Array.isArray(value) || !value.length || value.some((item) => typeof item !== "string")))
    throw new Error(`${named} takes paths, ${entry.takes ?? "a list of paths or globs"} that replaces the current list (none alone clears it). Accepted form: ${acceptedProposalExample(setting, entry)}`)
  if (!entry.list && (typeof value !== "string" || !value.trim()))
    throw new Error(`${named} takes value, ${entry.takes ?? "a command"}, none to turn it off or default to remove it. Accepted form: ${acceptedProposalExample(setting, entry)}`)
  const payload = { setting, value }
  await applySetting(workspace, undefined, payload, { check: true })
  return payload
}

function acceptedProposalExample(setting, entry) {
  if (entry.list) {
    const sample = setting === "testing.artifacts" ? ["dist", "web/build", "**/coverage"]
      : setting === "testing.overlays" ? ["#hud", ".debug-panel"]
        : ["<item>"]
    return JSON.stringify({ setting, paths: sample, reason: "<why this setting is needed>" })
  }
  const sample = setting === "testing.probe" ? "window.__scene?.report()"
    : setting === "testing.motion" ? "test/motion.json"
      : setting === "testing.assets" ? "assets/assets.json"
        : setting === "testing.finish" ? "solid"
          : entry.json ? "{\"interpreters\":{\".ts\":\"node --experimental-strip-types\"}}"
            : "<command>"
  return JSON.stringify({ setting, value: sample, reason: "<why this setting is needed>" })
}

// The setting a change lands on: a team.* setup, test command or artifact list main names is this
// project's. Changes with the same target replace each other, newest last.
export function settingTarget(setting) {
  return PROJECT_FORM[setting] ?? setting
}

/**
 * The value a project setting's key holds now in its file ({ present, value }), and the one the
 * payload writes: what undoing it puts back, and what it must still read to be undone.
 */
export async function projectValues(workspace, payload) {
  const entry = PROPOSABLE[payload.setting]
  const file = (entry.file === "production" ? await (await import("./production-records.js")).readProductionFile(workspace) : await readSettings(workspace)) ?? {}
  return { previous: Object.hasOwn(file, entry.key) ? { present: true, value: file[entry.key] } : { present: false }, written: testingValue(entry, payload.value) }
}

/** Puts a project setting's key back as `previous` ({ present, value }) recorded. */
export async function restoreProjectValue(workspace, payload, previous) {
  return writeKey(workspace, PROPOSABLE[payload.setting], previous.present ? previous.value : undefined)
}

/** The file a project setting is kept in. */
export function settingFile(setting) {
  return PROPOSABLE[setting]?.file === "production" ? PRODUCTION_FILE : SETTINGS_FILE
}

/**
 * Applies an accepted setting: team.* through updateTeam under the registry lock, as nurelcode team
 * set does, and testing.* to .nurel/testing.json, each validated in full first. check: true only
 * validates. For testing.*, none turns the command off (null) and default removes the key.
 */
export async function applySetting(workspace, registry, payload, { check = false } = {}) {
  const entry = PROPOSABLE[payload.setting]
  if (entry.key) return writeKey(workspace, entry, testingValue(entry, payload.value), { check })
  if (!registry) throw new Error("A team setting needs the registry it applies to")
  const { loadRegistry, updateRegistry, validateRegistry } = await import("./registry.js")
  const { updateTeam } = await import("./team-config.js")
  const change = (current) => updateTeam(current, { [entry.option]: payload.value })
  // Team settings are every project's (the machine's), as nurelcode team set makes them.
  return check ? validateRegistry(change(await loadRegistry(registry))) : updateRegistry(registry, change, { machine: true })
}

// Writes a project setting's key in its file, checked in full first; check: true only checks. A test
// command written is recorded for the tasks that froze another (src/team-test-tiers.js), and a test
// setting written releases every merge gate that waits for a test command (src/team-gate-wait.js).
async function writeKey(workspace, entry, value, options) {
  if (entry.file !== "production") {
    const { releaseGates } = await import("./team-gate-wait.js")
    const { recordTestingChange } = await import("./team-test-tiers.js")
    const written = await setTestingKey(workspace, entry.key, value, options)
    if (options?.check) return written
    await recordTestingChange(workspace, entry.key)
    await releaseGates(workspace)
    return written
  }
  const { setProductionKey } = await import("./production-records.js")
  return setProductionKey(workspace, entry.key, value, options)
}

// A testing.json value as a setting writes it: none turns a command off (null), default removes the
// key (undefined), and none alone clears an artifact list, as it does team.worktreeArtifacts.
// A JSON setting takes an object as JSON text: none or default removes it.
function testingValue(entry, value) {
  if (entry.list) return value.length === 1 && value[0] === "none" ? undefined : value
  if (entry.json) return ["none", "default"].includes(value) ? undefined : jsonSetting(value, entry)
  return value === "none" ? null : value === "default" ? undefined : value
}

function jsonSetting(value, entry) {
  try { return JSON.parse(value) } catch (error) { throw new Error(`${entry.label} takes ${entry.takes}; that is not JSON (${error.message})`) }
}

// What a change reads as, with where it applies: "project setup (.nurel/testing.json) = npm --prefix
// web ci, for this project only".
export function settingWording(payload, length = 200) {
  const value = Array.isArray(payload.value) ? payload.value.join(", ") : String(payload.value)
  return `${PROPOSABLE[payload.setting]?.label ?? payload.setting} = ${value.length > length ? `${value.slice(0, length - 1)}…` : value}, ${/^(?:testing|production)\./.test(payload.setting) ? "for this project only" : "for every project"}`
}
