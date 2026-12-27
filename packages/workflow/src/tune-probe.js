import { execFile } from "node:child_process"
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { effortOptions, effortProfile } from "./effort-policy.js"
import { cli, runOutcome } from "./engine/index.js"
import { resolveModel } from "./registry.js"
import { profileSettings } from "./task-profiles.js"
import { runBoundedCommand } from "./team-command.js"
import { laneKey } from "./team-config.js"
import { readTeamPause } from "./team-pause.js"
import { liveLoad, modelRoute } from "./team-placement.js"
import { teamStore } from "./team-store.js"
import { runGit } from "./team-worktree.js"
import { recordModel, roleInstructions } from "./tune-evidence.js"
import { readTuneSettings, roleModels } from "./tune-triggers.js"
import { PENDING_PROBE, probePair, roleTuning, settleProbe, tunedDefaults, tunedSkills } from "./tuning.js"

/**
 * The hard signals a replay compares, per recorded task, and the direction that is better. Each is
 * measured from the runtime events, elapsed time and any independently run checks.
 */
export const PROBE_SIGNALS = {
  finished: "more", testsPassed: "more", toolErrors: "less", guardTrips: "less", tokens: "less", minutes: "less",
}

// How much worse a cost signal (tokens, minutes) may get before it counts as a regression: replays of
// one task vary by about this much on the same overlay, so a smaller change is noise.
const COST_NOISE = 0.15

/**
 * Whether a candidate overlay's replays regress against the base's: totals of PROBE_SIGNALS over the
 * same tasks, { [signal]: number } each. A count that should be more (finished, testsPassed) may not
 * drop; one that should be less may not rise, tokens and minutes beyond COST_NOISE. Resolves
 * { status: "passed" | "regressed", regressions: [signal] }.
 */
export function probeVerdict(base, candidate) {
  const regressions = Object.entries(PROBE_SIGNALS).filter(([signal, better]) => {
    if (!Number.isFinite(base[signal]) || !Number.isFinite(candidate[signal])) return false
    if (better === "more") return candidate[signal] < base[signal]
    const allowed = ["tokens", "minutes"].includes(signal) ? base[signal] * (1 + COST_NOISE) : base[signal]
    return candidate[signal] > allowed
  }).map(([signal]) => signal)
  return { status: regressions.length ? "regressed" : "passed", regressions }
}

// Replays use the current registry and a separate lane serving the same weights.
// A recording supplies one positional task, never runtime flags, credentials or commands.
export async function replayProbe({ registryFile, registry, workspace, model, version, runs, session, progress = () => {}, project }) {
  const pending = (reason) => ({ status: PENDING_PROBE, version, reason })
  if (!runs?.length) return pending("no recorded tasks to replay")
  if ((await readTuneSettings(registryFile)).idle !== "run") return pending("automatic replay is off (nurelcode tune set --idle run)")
  const pair = await probePair(registryFile, model, version)
  if (!pair) return pending("the version to compare has changed")
  const main = resolveModel(registry, registry.main)
  const primary = laneKey(main.provider, main.model)
  const candidates = roleModels(registry).get(model)?.references ?? []
  const reference = candidates.find((item) => {
    const selected = resolveModel(registry, item, false)
    const lane = laneKey(selected.provider, selected.model)
    const route = modelRoute(registry, item)
    return selected.model.tools && !route.busy && route.ready !== false && lane !== primary
      && !lane.startsWith(primary + "#") && !primary.startsWith(lane + "#")
  })
  if (!reference) return pending("no separate idle lane serves this model")
  const selected = resolveModel(registry, reference)
  const lane = laneKey(selected.provider, selected.model)
  const idle = async () => {
    if ((await readTuneSettings(registryFile)).idle !== "run") return false
    const route = modelRoute(registry, reference)
    if (route.busy || route.ready === false) return false
    const folder = path.join(workspace, ".nurel", "team")
    if (!await stat(folder).catch((error) => { if (error.code !== "ENOENT") throw error })) return true
    const store = await teamStore(workspace, { initialize: false })
    if (await readTeamPause(store) || (await store.tasks({ activeOnly: true })).length) return false
    const load = await liveLoad(store, registry, { fetch })
    return !load.get(lane) && !load.get(primary)
  }
  const tasks = runs.map(({ record }) => {
    const message = cli.replayPrompt(record?.args)
    if (!message || recordModel(record) !== model) return
    if (record.revision !== undefined && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(record.revision)) return
    return { message, revision: record.revision }
  })
  if (tasks.includes(undefined)) return pending("the set contains a dirty checkout or a task that needs more than a standalone prompt")
  const roles = pair.meta.roles.filter((role) => roleTuning(pair.base, role) !== roleTuning(pair.candidate, role)
    || JSON.stringify(tunedDefaults(pair.base, role)) !== JSON.stringify(tunedDefaults(pair.candidate, role))
    || role === "main" && [pair.base, pair.candidate].some((overlay) => tunedSkills(overlay).length))
  if (!roles.length) return pending("no changed role to probe")
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-replay-")))
  const compare = async () => {
    const { EDITOR, editorConfig, runtimeSession, tuneGateway } = await import("./tune-editor.js")
    const gateway = await tuneGateway(selected, registryFile, workspace, project)
    const revision = (await runGit(workspace, ["rev-parse", "--verify", "HEAD"])).toString().trim()
    const totals = { base: {}, candidate: {} }
    for (const role of roles) {
      const instructions = roleInstructions(registry, registryFile, workspace, model, role)
      if (!instructions || instructions.startsWith("(NurelCode could not")) return pending("missing role instructions for " + role)
      for (const [index, task] of tasks.entries()) {
        for (const side of ["base", "candidate"]) {
          if (!await idle()) return pending("waiting for idle capacity")
          const folder = path.join(root, role + "-" + index + "-" + side)
          const state = folder + "-runtime"
          const overlay = pair[side]
          const skills = role === "main" ? tunedSkills(overlay) : []
          const mission = [instructions, roleTuning(overlay, role), ...skills.map((skill) => skill.description + " (see .skills/" + skill.name + "/SKILL.md)"),
            "Replay the recorded task here with file tools only. Stay inside this checkout. Automated checks run separately."].filter(Boolean).join("\n\n")
          const config = editorConfig(registry, registryFile, folder, reference, mission)
          const agent = config.agent[EDITOR]
          const defaults = tunedDefaults(overlay, role)
          const profile = profileSettings(registry)[defaults.profile]
          if (profile) agent.steps = Math.ceil(agent.steps * profile.budget)
          agent.options = effortOptions(effortProfile(selected.provider, selected.model), defaults.effort ?? profile?.effort)
          if (role === "reviewer") agent.permission.edit = "deny"
          progress(`Replaying ${role} task ${index + 1} of ${tasks.length} with the ${side} on ${reference}.`)
          await runGit(workspace, ["worktree", "add", "--detach", folder, task.revision ?? revision])
          try {
            if (skills.length) await mkdir(path.join(folder, ".skills"))
            for (const skill of skills) {
              const directory = path.join(folder, ".skills", skill.name)
              await mkdir(directory)
              await writeFile(path.join(directory, "SKILL.md"), overlay.files["skills/" + skill.name + "/SKILL.md"])
            }
            const started = performance.now()
            const result = await (session ?? runtimeSession)({ folder, state, config, message: task.message, gateway, isolated: true })
            const signals = measured(result, (performance.now() - started) / 60000)
            if (!signals) return pending("a replay ended without a measurable final result")
            signals.testsPassed = await checkReplay(folder, task.message)
            for (const key of Object.keys(PROBE_SIGNALS)) totals[side][key] = (totals[side][key] ?? 0) + signals[key]
          } finally {
            await runGit(workspace, ["worktree", "remove", "--force", folder])
          }
        }
      }
    }
    if (!await idle()) return pending("activity changed during replay")
    if (!totals.base.finished && !totals.candidate.finished) return pending("neither version finished a task")
    return { ...probeVerdict(totals.base, totals.candidate), ...totals, tasks: tasks.length, roles, version }
  }
  const result = await compare().catch((error) => pending("replay incomplete (" + error.message.split("\n")[0].slice(0, 200) + ")"))
    .finally(() => rm(root, { recursive: true, force: true }))
  if (result.status === PENDING_PROBE) return result
  return await settleProbe(registryFile, pair, result) ? result : pending("the overlay changed during replay")
}

function measured(result, minutes) {
  if (!Array.isArray(result.events) || !runOutcome(result).ok) return
  const steps = result.events.filter((event) => event.type === "step_finish").map((event) => event.part)
  if (!["stop", "length", "content-filter"].includes(steps.at(-1)?.reason)) return
  const tokens = steps.reduce((sum, step) => sum + (step.tokens?.total ?? step.tokens?.input + step.tokens?.output), 0)
  if (!Number.isSafeInteger(tokens) || tokens <= 0) return
  const errors = result.events.filter((event) => event.type === "tool_use" && event.part?.state?.status === "error")
  const duration = result.events.at(-1).timestamp - result.events[0].timestamp
  return { finished: Number(steps.at(-1).reason === "stop"), tokens, minutes: duration > 0 ? duration / 60000 : minutes, toolErrors: errors.length,
    guardTrips: errors.filter((event) => /permission|denied|not allowed|forbidden/i.test(event.part.state.error)).length }
}

// Never pass text from a recording to a shell. Project code can run only
// inside the same OS boundary as a council check, with no provider credentials.
async function checkReplay(folder, message) {
  const command = /\b(node --test|npm test)(?=[.\s`'"]|$)/.exec(message)
  if (command) {
    if (!/^[.`'"]*(?:$|\n)/.test(message.slice(command.index + command[0].length).trim()))
      throw new Error("replay needs an unambiguous test command")
    const { findBwrap, sandboxCommand, settleSandbox } = await import("./council-sandbox.js")
    const bounded = sandboxCommand({ sandbox: folder, command: command[1] === "npm test" ? "npm test" : "node --test", bwrap: await findBwrap() })
    if (!bounded) throw new Error("no sandbox is available for the recorded tests")
    await mkdir(folder + ".tmp", { mode: 0o700 })
    const result = await runBoundedCommand({ directory: folder, command: bounded, deadline: Date.now() + 120000,
      env: { PATH: process.env.PATH, HOME: folder + ".tmp" } })
    if (!(await settleSandbox(folder)).settled || result.background || result.timedOut || ![0, 1].includes(result.code)
      || /sandbox-exec:|bwrap:|command not found|Missing script:/.test(result.stderr)) throw new Error("could not verify the sandboxed test run")
    return Number(result.passed)
  }
  const check = /\bnode --check ([\w./-]+\.[cm]?js)\b/.exec(message)
  if (!check) return 0
  const file = path.resolve(folder, check[1])
  if (!file.startsWith(folder + path.sep) || await realpath(file).catch(() => "") !== file || !(await stat(file)).isFile()) return 0
  return promisify(execFile)(process.execPath, ["--check", file], { cwd: folder, timeout: 10000, env: {} })
    .then(() => 1, (error) => { if (error.code === 1) return 0; throw error })
}
