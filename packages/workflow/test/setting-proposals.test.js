import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { applyProjectChange, decideProposal, goalSummary, assessGoal, loadGoal, projectChanges, proposeGoalChange, settingProposals, setUserGoal, undoProjectChange } from "../src/goal.js"
import { goalTools } from "../src/goal-tools.js"
import { loadRegistry, saveRegistry } from "../src/registry.js"
import { resolveTesting } from "../src/test-tiers.js"
import { settingWording } from "../src/setting-proposals.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { removeLast } from "./fixtures/remove-last.js"

async function workspace(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-setting-proposals-")))
  removeLast(t, directory)
  await mkdir(path.join(directory, ".nurel"))
  const registry = path.join(directory, "registry.json")
  await saveRegistry(registry, teamRegistry())
  const toasts = []
  const lead = goalTools({ client: { tui: { showToast: async (toast) => { toasts.push(toast.body) } } }, directory }, { workspace: directory, registry, coordinator: "nurel" })
  const context = (agent = "nurel") => ({ sessionID: "ses_main", agent, abort: new AbortController().signal, metadata() {} })
  const set = async (args, agent) => JSON.parse(await lead.tools.workflow_team_propose.execute(args, context(agent)))
  const status = async () => JSON.parse(await lead.tools.workflow_goal_status.execute({}, context()))
  const testing = async () => JSON.parse(await readFile(path.join(directory, ".nurel/testing.json"), "utf8").catch(() => "{}"))
  return { directory, registry, set, status, testing, toasts }
}

// Proposals stored before project settings applied at once, as a user's ledger holds them.
async function waiting(directory, proposals) {
  const ledger = await loadGoal(directory)
  ledger.proposals.push(...proposals.map(([id, setting, value, at]) => ({ id, action: "setting", payload: { setting, value }, reason: "the setup failed", by: "nurel", at, status: "pending", goal: null })))
  ledger.counters.proposal = Math.max(ledger.counters.proposal, ...proposals.map(([id]) => Number(id.slice(1))))
  await writeFile(path.join(directory, ".nurel/goal.json"), JSON.stringify(ledger))
}

test("main sets a project setting at once, never waiting on the user, who sees it with a notice and in the log", async (t) => {
  const { directory, registry, set, status, testing, toasts } = await workspace(t)
  await setUserGoal(directory, "Ship the three.js game", "ses_main")
  const before = await loadRegistry(registry)
  // One project's setup, accepted for every project, once failed every task of a fresh project.
  const result = await set({ setting: "team.worktreeSetup", value: "npm --prefix web ci", reason: "web tests exit 127: the candidate tree has no web/node_modules" })
  assert.deepEqual(result, { applied: "P1", set: "project setup (.nurel/testing.json) = npm --prefix web ci, for this project only", saved_as: "testing.setup",
    next: "New tasks use it. The user may undo it in /lessons; workflow_goal_status shows if they did." })
  assert.deepEqual(await testing(), { setup: "npm --prefix web ci" })
  assert.deepEqual((await resolveTesting(directory, { registrySetup: "npm ci" })).setup, { command: "npm --prefix web ci", source: ".nurel/testing.json" })
  assert.deepEqual(await loadRegistry(registry), before, "no project's setting reaches the registry")
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(toasts, [{ title: "Main changed a project setting", message: "P1 project setup (.nurel/testing.json) = npm --prefix web ci, for this project only · undo in /lessons", variant: "info", duration: 6000 }])
  assert.deepEqual(goalSummary(await assessGoal(directory, await loadGoal(directory))).pending, [], "a project setting is never a goal change")
  assert.deepEqual(settingProposals(await loadGoal(directory)), [], "nothing waits for the user")
  assert.deepEqual((await status()).changes, [{ id: "P1", wording: "project setup (.nurel/testing.json) = npm --prefix web ci, for this project only", status: "applied" }])
  await set({ setting: "testing.artifacts", paths: ["web/dist"], reason: "the web build writes web/dist" })
  // A changed test command reaches running tasks at their next check, so main need not restart one for it.
  assert.equal((await set({ setting: "team.test", value: "npm --prefix web test", reason: "the root has no test script" })).next,
    "New tasks use it, and a running task that froze another command runs this one from its next merge-gate check, which its log and your inbox note, so no task needs restarting for it. The user may undo it in /lessons; workflow_goal_status shows if they did.")
  assert.deepEqual(await testing(), { setup: "npm --prefix web ci", artifacts: ["web/dist"], full: "npm --prefix web test" })
  assert.deepEqual((await resolveTesting(directory)).artifacts, ["web/dist"])
  await assert.rejects(set({ setting: "team.test", value: "npm --prefix web test", reason: "again" }), /project full test command \(\.nurel\/testing\.json\) = npm --prefix web test, for this project only is already so; nothing changed/)
})

test("main names the app's overlays for scene-only screenshots at once, as a list of CSS selectors, and undo takes them back", async (t) => {
  const { directory, registry, set, testing } = await workspace(t)
  await writeFile(path.join(directory, ".nurel/testing.json"), JSON.stringify({ serve: "npm run dev" }))
  const result = await set({ setting: "testing.overlays", paths: ["#hud", ".help-panel"], reason: "the help panel covers the biplane in scene-only shots" })
  assert.equal(result.set, "project overlays hidden in scene-only screenshots (.nurel/testing.json) = #hud, .help-panel, for this project only")
  assert.deepEqual(await testing(), { serve: "npm run dev", overlays: ["#hud", ".help-panel"] })
  await assert.rejects(set({ setting: "testing.overlays", value: "#hud", reason: "x" }), /testing\.overlays takes paths, a list of CSS selectors that replaces the current list \(none alone clears it\)/)
  await assert.rejects(set({ setting: "testing.overlays", paths: ["#hud {}"], reason: "x" }), /overlays in .* without braces or line breaks/)
  await undoProjectChange(directory, result.applied, { by: "user", registry })
  assert.deepEqual(await testing(), { serve: "npm run dev" }, "the file is as it was before")
})

test("main sets the app's scene probe at once, as a JavaScript expression, and undo takes it back", async (t) => {
  const { directory, registry, set, testing } = await workspace(t)
  await writeFile(path.join(directory, ".nurel/testing.json"), JSON.stringify({ serve: "npm run dev" }))
  const result = await set({ setting: "testing.probe", value: "window.__scene?.report()", reason: "judge the wingspan against the door from numbers, not pixels" })
  assert.equal(result.set, "project scene probe evaluated in screenshots (.nurel/testing.json) = window.__scene?.report(), for this project only")
  assert.deepEqual(await testing(), { serve: "npm run dev", probe: "window.__scene?.report()" })
  await assert.rejects(set({ setting: "testing.probe", reason: "x" }), /testing\.probe takes value, a JavaScript expression such as window\.__scene\?\.report\(\), none to turn it off or default to remove it/)
  await assert.rejects(set({ setting: "testing.probe", value: "x".repeat(1001), reason: "x" }), /probe in .* must be a JavaScript expression of at most 1000 characters/)
  const off = await set({ setting: "testing.probe", value: "none", reason: "the report hangs the page" })
  assert.deepEqual(await testing(), { serve: "npm run dev", probe: null })
  await undoProjectChange(directory, off.applied, { by: "user", registry })
  await undoProjectChange(directory, result.applied, { by: "user", registry })
  assert.deepEqual(await testing(), { serve: "npm run dev" }, "the file is as it was before")
})

test("a newer value replaces the older at once, the log shows the order, and undo goes newest first back to what was there", async (t) => {
  const { directory, registry, testing } = await workspace(t)
  const apply = (value) => applyProjectChange(directory, { action: "setting", payload: { setting: "testing.setup", value }, reason: "the checkout needs its packages", by: "nurel", registry })
  await writeFile(path.join(directory, ".nurel/testing.json"), JSON.stringify({ setup: "make deps" }))
  const plain = await apply("npm install --no-audit --no-fund")
  const guarded = await apply("test ! -f package.json || npm install --no-audit --no-fund")
  assert.deepEqual(await testing(), { setup: "test ! -f package.json || npm install --no-audit --no-fund" })
  const log = projectChanges(await loadGoal(directory))
  assert.deepEqual(log.map((item) => [item.id, item.status]), [[guarded.id, "applied"], [plain.id, "applied"]], "newest first")
  assert.ok(log.every((item) => typeof item.when === "string" && item.when.length > 0))
  await assert.rejects(undoProjectChange(directory, plain.id, { by: "user", registry }), new RegExp(`${guarded.id} changed testing.setup after ${plain.id}; undo ${guarded.id} first`))
  await undoProjectChange(directory, guarded.id, { by: "user", registry })
  assert.deepEqual(await testing(), { setup: "npm install --no-audit --no-fund" })
  await undoProjectChange(directory, plain.id, { by: "user", registry })
  assert.deepEqual(await testing(), { setup: "make deps" }, "the value from before main's changes is back")
  assert.deepEqual(projectChanges(await loadGoal(directory)).map((item) => [item.id, item.status]), [[guarded.id, "undone"], [plain.id, "undone"]])
  await assert.rejects(undoProjectChange(directory, plain.id, { by: "user", registry }), new RegExp(`${plain.id} was already undone`))
  // A hand edit since is the user's: undo leaves it.
  const again = await apply("npm ci")
  await writeFile(path.join(directory, ".nurel/testing.json"), JSON.stringify({ setup: "pnpm install" }))
  await assert.rejects(undoProjectChange(directory, again.id, { by: "user", registry }), /testing\.setup was changed in \.nurel\/testing\.json since P\d+; change it there/)
})

test("an older proposal for a setting never applies after a newer one: accepting the newer retires it, and a value main sets retires any still waiting", async (t) => {
  const { directory, registry, testing } = await workspace(t)
  // a sample project: P2 unguarded, then P4 guarded, both waiting; the user accepted P4, then P2, and the
  // stale P2 overwrote P4.
  await waiting(directory, [["P2", "testing.setup", "npm install --no-audit --no-fund", "2026-10-23T16:20:00.000Z"],
    ["P4", "testing.setup", "test ! -f package.json || npm install --no-audit --no-fund", "2026-10-23T16:25:00.000Z"]])
  await decideProposal(directory, "P4", { accept: true, by: "user", kind: "setting", registry })
  assert.equal(settingProposals(await loadGoal(directory), { all: true }).find((item) => item.id === "P2").status, "superseded")
  await assert.rejects(decideProposal(directory, "P2", { accept: true, by: "user", kind: "setting", registry }), /P2 was already superseded/)
  assert.deepEqual(await testing(), { setup: "test ! -f package.json || npm install --no-audit --no-fund" }, "the newer, guarded setup stays")
  // In the other order the older one is refused at its accept, still before the newer is decided.
  await waiting(directory, [["P6", "testing.full", "npm test", "2026-10-23T16:30:00.000Z"], ["P7", "team.test", "npm --prefix web test", "2026-10-23T16:31:00.000Z"]])
  const stale = await decideProposal(directory, "P6", { accept: true, by: "user", kind: "setting", registry })
  assert.deepEqual([stale.status, stale.decision], ["superseded", "P7 sets it later"])
  assert.equal(Object.hasOwn(await testing(), "full"), false, "nothing was applied")
  // A value main sets now retires a proposal for the same setting still waiting from before.
  await waiting(directory, [["P8", "testing.lint", "eslint .", "2026-10-23T16:32:00.000Z"]])
  const applied = await applyProjectChange(directory, { action: "setting", payload: { setting: "testing.lint", value: "npm run lint" }, reason: "eslint needs its config", by: "nurel", registry })
  const retired = settingProposals(await loadGoal(directory), { all: true }).find((item) => item.id === "P8")
  assert.deepEqual([retired.status, retired.decision], ["superseded", `${applied.id} set it later`])
  await assert.rejects(decideProposal(directory, "P8", { accept: true, by: "user", kind: "setting", registry }), /P8 was already superseded/)
  assert.equal((await testing()).lint, "npm run lint")
})

test("main sets only this project's settings, with values the checks accept, as a lead; every project's team settings stay the user's", async (t) => {
  const { directory, registry, set } = await workspace(t)
  for (const [args, pattern] of [
    [{ setting: "providers.lan.apiKeyEnv", value: "STOLEN", reason: "x" }, /providers\.lan\.apiKeyEnv cannot be set\. Main sets only this project's testing\.setup, .*testing\.serve, testing\.overlays, testing\.probe, testing\.motion, testing\.assets, testing\.finish, testing\.challenges, production\.hosts, production\.urls, production\.paths, production\.services, production\.checks; keys, endpoints, models and permissions are the user's to change/],
    [{ setting: "team.concurrency", value: "4", reason: "x" }, /team\.concurrency cannot be set/],
    [{ setting: "team.merge", value: "auto", reason: "x" }, /team\.merge cannot be set/],
    [{ setting: "team.maxSteps", value: "256", reason: "x" }, /team\.maxSteps applies to every project, so main cannot change it from a project\. If it blocks the work, tell the user what failed without it; they set it with nurelcode team set --max-steps\./],
    [{ setting: "team.setupTimeoutMs", value: "900000", reason: "x" }, /team\.setupTimeoutMs applies to every project/],
    [{ setting: "team.worktreeArtifacts", paths: [".nurel/cache"], reason: "x" }, /Invalid artifacts in .*testing\.json/],
    [{ setting: "team.worktreeArtifacts", value: "web/dist", reason: "x" }, /team\.worktreeArtifacts takes paths/],
    [{ setting: "team.test", reason: "x" }, /team\.test takes value, a command, none to turn it off or default to remove it/],
    [{ setting: "testing.full", value: "x".repeat(2001), reason: "x" }, /full in .* must be a command of at most 2000 characters/],
    [{ setting: "team.test", value: "npm test" }, /A reason is required/],
  ]) await assert.rejects(set(args), pattern, JSON.stringify(args).slice(0, 80))
  await assert.rejects(set({ setting: "team.test", value: "npm test", reason: "x" }, "nurel-writer"), /Only the nurel coordinator/)
  assert.deepEqual((await loadGoal(directory)).proposals, [], "a refused setting records nothing")
  assert.deepEqual(await loadRegistry(registry), teamRegistry())
  await assert.rejects(proposeGoalChange(directory, { action: "setting", payload: { setting: "team.test", value: "npm test" }, reason: "x", by: "nurel" }), /action must be goal, add, revise, drop, finish, abandon/)
})

test("a proposed setting's wording is cut short in lists and shown whole where it is accepted", () => {
  const value = `npm ci && ${"npm run build:part && ".repeat(20)}npm test`
  assert.ok(settingWording({ setting: "team.test", value }).length < value.length, "a list shows it cut short")
  assert.equal(settingWording({ setting: "team.test", value }, Infinity), `team test command = ${value}, for every project`)
  assert.match(settingWording({ setting: "team.worktreeArtifacts", value: ["a/", "b/"] }, Infinity), /= a\/, b\/,/)
})

test("L53 + S167: workflow_team_propose refusal on invalid argument form shows the complete accepted JSON form once", async (t) => {
  const { set, testing } = await workspace(t)
  await assert.rejects(
    set({ setting: "testing.artifacts", value: "*.glb.import", reason: "allow import sidecars" }),
    (error) => {
      assert.match(error.message, /Accepted form: \{"setting":"testing\.artifacts","paths":\["dist","web\/build","\*\*\/coverage"\],"reason":"<why this setting is needed>"\}/)
      assert.equal(error.message.split("Accepted form:").length, 2, "accepted form is shown once")
      return true
    },
  )
  await assert.rejects(
    set({ setting: "testing.artifacts", paths: [], reason: "empty list" }),
    /Accepted form: \{"setting":"testing\.artifacts","paths":/,
  )
  await assert.rejects(
    set({ setting: "testing.artifacts", paths: ["**/*.glb.import"], reason: "bad glob" }),
    /not \*\*\/\*\.ext/,
  )
  await assert.rejects(
    set({ setting: "testing.full", reason: "missing value" }),
    /Accepted form: \{"setting":"testing\.full","value":"<command>","reason":"<why this setting is needed>"\}/,
  )
  const applied = await set({ setting: "testing.artifacts", paths: ["models/*.import"], reason: "allow sidecars" })
  assert.ok(applied.applied)
  assert.deepEqual((await testing()).artifacts, ["models/*.import"])
})
