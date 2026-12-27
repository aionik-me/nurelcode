import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "./config.js"
import { freezeReviewer, freezeTask } from "./team-config.js"
import { reviewerSystem } from "./team-review-config.js"
import { writerSystem } from "./team-writer.js"
import { outcomeModel, roleModels, roughResults } from "./tune-triggers.js"
import { TUNING_LIMITS, TUNING_ROLES, referenceModel, tuningFolder, tuningKey } from "./tuning.js"

// The evidence a tune's editors read (src/tune-editor.js), as files in a scratch folder, built from
// what NurelCode already records: runs recorded with nurelcode run --record (record.json and
// transcript.jsonl, src/headless-run.js), the model's recent coding-task outcomes
// (src/team-outcomes.js) and its timing-log requests, tool calls and guard events (src/timing-log.js),
// the overlay in use and each role's prompt as NurelCode builds it. A transcript is rendered in the
// [ACTION] / [OBSERVATION] / [ERROR] / [THINKING] / [ASSISTANT] grammar Harness² reads, with long
// observations clipped. Every file has a label (run-1, outcomes, guards ...) that an edit cites.
// A library, not a plugin.

// Characters: an observation or thought past OBSERVATION keeps its start and says how much was cut;
// a call's arguments past ARGUMENTS too; a rendered run past RUN keeps its start and end, where the
// task and the outcome are. An editor on a local model reads all of it, so the pack stays small.
const OBSERVATION = 4000
const ARGUMENTS = 400
const RUN = 60000
// The newest recorded runs of the model a pack holds, and the outcomes it lists.
const RUNS = 6
const OUTCOMES = 20

/** A recorded run's model: the identity of the one its main ran (record.json's registry), as overlays are keyed. */
export function recordModel(record) {
  return record.registry ? referenceModel(record.registry, record.registry.main) : undefined
}

/**
 * The recorded runs a tune of model reads: those named (folders holding record.json and
 * transcript.jsonl), else the newest under the workspace's .nurel/records. A run recorded on another
 * model, or without a JSON transcript, is skipped with why. Resolves { runs: [{ folder, record }],
 * skipped: [reason] }, newest first.
 */
export async function findRecords(workspace, model, named = []) {
  const root = path.join(workspace, ".nurel", "records")
  const folders = named.length ? named.map((folder) => path.resolve(folder))
    : (await readdir(root, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory()).map((entry) => path.join(root, entry.name))
  const read = await Promise.all(folders.map(async (folder) => {
    const record = await readFile(path.join(folder, "record.json"), "utf8").then(JSON.parse).catch(() => undefined)
    const transcript = await readFile(path.join(folder, "transcript.jsonl"), "utf8").then(() => true, () => false)
    if (!record || !transcript) return { skipped: `${folder} holds no record.json and transcript.jsonl from nurelcode run --record DIR -- run --format json MESSAGE` }
    if (recordModel(record) !== model) return { skipped: `${folder} was recorded on ${recordModel(record) ?? "an unknown model"}, not ${model}` }
    return { run: { folder, record } }
  }))
  return { runs: read.flatMap((item) => item.run ? [item.run] : []).sort((left, right) => String(right.record.at).localeCompare(String(left.record.at))).slice(0, RUNS),
    skipped: read.flatMap((item) => item.skipped ? [item.skipped] : []) }
}

/**
 * A run's JSON transcript (the runtime's run --format json events, one per line) in the grammar its
 * editors read: [THINKING] and [ASSISTANT] for reasoning and text, [ACTION] tool(arguments) with its
 * [OBSERVATION] or [ERROR], [ERROR] for a failed session, and a line where each step ends with why
 * and its tokens, so a moment can be cited by step. Lines that are not events are skipped.
 */
export function renderTranscript(text, { observation = OBSERVATION, total = RUN } = {}) {
  const clip = (value, limit) => {
    const shown = String(value ?? "").replaceAll("\u0000", "")
    return shown.length > limit ? `${shown.slice(0, limit)}…(+${shown.length - limit} characters clipped)` : shown
  }
  const events = text.split("\n").filter((line) => line.trim().startsWith("{")).flatMap((line) => {
    try { return [JSON.parse(line)] } catch { return [] }
  })
  const steps = { count: 0 }
  const lines = events.flatMap((event) => {
    if (event.error) return [`[ERROR] ${clip(event.error.data?.message ?? event.error.message ?? event.error.name ?? JSON.stringify(event.error), 300)}`]
    const part = event.part ?? {}
    if (["text", "reasoning"].includes(event.type) && typeof part.text === "string" && part.text.trim())
      return [`[${event.type === "text" ? "ASSISTANT" : "THINKING"}] ${clip(part.text.trim(), observation)}`]
    if (event.type === "tool_use") {
      const state = part.state ?? {}
      return [`[ACTION] ${part.tool ?? "tool"}(${clip(state.input === undefined ? "" : JSON.stringify(state.input), ARGUMENTS)})`,
        state.status === "error" ? `[ERROR] ${clip(state.error, observation)}` : `[OBSERVATION] ${clip(state.output ?? "", observation)}`]
    }
    if (event.type === "step_finish") {
      steps.count++
      const tokens = part.tokens ?? {}
      return [`--- step ${steps.count} ends: ${part.reason ?? "unknown"}${Number.isFinite(tokens.input) ? `; ${tokens.input} tokens in (${tokens.cache?.read ?? 0} cached), ${tokens.output ?? 0} out${tokens.reasoning ? ` (${tokens.reasoning} thinking)` : ""}` : ""} ---`]
    }
    return []
  })
  const rendered = lines.join("\n").trim()
  if (!rendered) return "(no events could be read from this transcript)"
  if (rendered.length <= total) return rendered
  return `${rendered.slice(0, total * 0.6)}\n…(+${rendered.length - total} characters clipped from the middle)…\n${rendered.slice(-total * 0.4)}`
}

/**
 * Writes a tune's evidence for model into scratch/context and resolves what it holds: labels (each
 * file an edit may cite), the roles it shows a prompt of, and the runs it skipped with why.
 * runs: findRecords's; base: the overlay a tune starts from (src/tuning.js baseOverlay); outcomes and
 * entries: the team's outcomes and the timing log's entries; observations: lines about the model's
 * server (src/context-strategy.js), if any.
 */
export async function buildEvidencePack({ scratch, registryFile, registry, workspace, model, roles, runs = [], skipped = [], base = { version: 0, files: {} }, outcomes = [], entries = [], observations = [] }) {
  const context = path.join(scratch, "context")
  await mkdir(path.join(context, "rollouts"), { recursive: true, mode: 0o700 })
  const write = async (name, text) => {
    await mkdir(path.dirname(path.join(context, name)), { recursive: true, mode: 0o700 })
    await writeFile(path.join(context, name), text.endsWith("\n") ? text : `${text}\n`, { mode: 0o600 })
  }
  const labels = runs.map((_, index) => `run-${index + 1}`)
  await Promise.all(runs.map(async (run, index) => write(`rollouts/${labels[index]}.md`, [`# ${labels[index]}`, "",
    `Task: ${(run.record.args ?? []).at(-1) ?? "(not recorded)"}`, `Recorded: ${run.record.at ?? "unknown"} · NurelCode ${run.record.versions?.nurelcode ?? "unknown"}`,
    `Outcome: exit ${run.record.outcome?.exitCode ?? "unknown"}${run.record.outcome?.last ? `, last reply finished ${run.record.outcome.last.finish}` : ""}${run.record.outcome?.continued ? ", continued once after a cut-off" : ""}`,
    "", renderTranscript(await readFile(path.join(run.folder, "transcript.jsonl"), "utf8"))].join("\n"))))
  const served = roleModels(registry).get(model)?.roles ?? []
  const tuned = TUNING_ROLES.filter((role) => (roles ?? served).includes(role))
  const prompts = Object.fromEntries(TUNING_ROLES.filter((role) => tuned.includes(role)).map((role) => [role, rolePrompt(registry, registryFile, workspace, model, role)]))
  await Promise.all(Object.entries(prompts).map(([role, text]) => write(`prompts/${role}.md`, text)))
  await write("outcomes.md", outcomesFile(registry, model, outcomes))
  await write("guards.md", guardsFile(registry, model, entries))
  if (observations.length) await write("continuity.md", ["# Thinking continuity on the model's server", "", ...observations].join("\n"))
  await Promise.all(Object.entries(base.files).map(([name, text]) => write(`overlay/${name}`, text)))
  const library = await readFile(path.join(tuningFolder(registryFile), tuningKey(model), "EXPERIENCE.md"), "utf8").catch(() => "")
  await write("library/EXPERIENCE.md", library || "No lessons from earlier tunes of this model yet.")
  const all = [...labels, "outcomes", "guards", ...observations.length ? ["continuity"] : []]
  await write("README.md", [`# Evidence for ${model}`, "",
    `Roles this model serves: ${served.join(", ") || "none now"}. This tune edits: ${tuned.join(", ")}.`, "",
    "Each file is a label an edit cites, with a step or line: run-2 step 14, guards, outcomes.", "",
    ...labels.map((label, index) => `- rollouts/${label}.md: a run recorded on ${runs[index].record.at ?? "an unknown date"}`),
    "- outcomes.md: the model's recent coding tasks and how they ended",
    "- guards.md: its requests, guard trips, cut-offs and tool errors from the timing log",
    ...observations.length ? ["- continuity.md: what its server reports about thinking continuity"] : [],
    `- prompts/<role>.md: each tuned role's prompt as NurelCode builds it now, before any overlay (${Object.keys(prompts).join(", ") || "none"})`,
    `- overlay/: the overlay in use (version ${base.version || "none"}), the base of every edit`,
    "- library/EXPERIENCE.md: lessons earlier tunes of this model recorded",
    ...skipped.length ? ["", "Runs left out:", ...skipped.map((reason) => `- ${reason}`)] : []].join("\n"))
  return { labels: all, roles: tuned, prompts: Object.keys(prompts), runs: labels.length, skipped }
}

/**
 * The prompt NurelCode builds now for role on a model, with no overlay: main's from the configuration
 * with that model as main, a coder's or reviewer's from a task frozen for an enabled agent of that
 * role on the model. A role the model serves through no agent, or one that cannot be built, says why.
 */
export function roleInstructions(registry, registryFile, workspace, model, role) {
  const references = roleModels(registry).get(model)?.references ?? []
  const owned = (item) => references.includes(item.model)
  try {
    if (role === "main") {
      const reference = references.find((candidate) => candidate === registry.main) ?? references[0]
      return reference ? buildConfig({ ...registry, main: reference }, registryFile, workspace, process.env, new Set(), {}, []).agent.nurel.prompt : undefined
    }
    const [name, item] = Object.entries(registry.specialists).find(([, entry]) => entry.enabled && entry.kind === "agent" && (entry.role ?? "reviewer") === role && owned(entry)) ?? []
    if (!item) return undefined
    return role === "coder" ? writerSystem({ agent: name, snapshot: freezeTask(registry, name) }) : reviewerSystem({ reviewer: { agent: name, snapshot: freezeReviewer(registry, name) } })
  } catch (error) {
    return `(NurelCode could not build this prompt here: ${error.message})`
  }
}

export function rolePrompt(registry, registryFile, workspace, model, role) {
  const built = roleInstructions(registry, registryFile, workspace, model, role)
  return [`# ${role}'s prompt on ${model}`, "",
    `An overlay adds at most ${TUNING_LIMITS[role]} characters of always-on text to it (its guidance/${role}.md with tools.md).`, "",
    built ?? `(No enabled ${role} runs on this model now; its guidance applies once one does.)`].join("\n")
}

function outcomesFile(registry, model, outcomes) {
  const mine = outcomes.filter((outcome) => outcomeModel(registry, outcome) === model).slice(0, OUTCOMES)
  if (!mine.length) return "# Outcomes\n\nNo coding task on this model has finished yet."
  return ["# Outcomes", "", `The ${mine.length} newest coding tasks on this model, newest first.`, "",
    "| task | kind | profile | effort | tier | minutes | requests | tool calls | review rounds | ended |", "|---|---|---|---|---|---|---|---|---|---|",
    ...mine.map((outcome) => `| ${outcome.taskID} | ${outcome.kind} | ${outcome.profile ?? "-"} | ${outcome.effort ?? "default"} | ${outcome.tier ?? "-"} | ${outcome.minutes} | ${outcome.requests} | ${outcome.toolCalls} | ${outcome.reviewRounds} | ${outcome.outcome} |`)].join("\n")
}

function guardsFile(registry, model, entries) {
  const result = roughResults(registry, { outcomes: [], entries }).find((item) => item.model === model)
  if (!result?.metrics.requests) return "# Guards\n\nThe timing log has no requests of this model in the days read."
  const metrics = result.metrics
  return ["# Guards", "", `From the timing log: ${metrics.requests} requests, ${metrics.cutOffs} cut off at their output limit, ${metrics.toolCalls} tool calls of which ${metrics.toolErrors} ended in an error.`, "",
    "Guard trips (each is NurelCode correcting the model):", ...Object.keys(metrics.byGuard).length ? Object.entries(metrics.byGuard).map(([key, count]) => `- ${key}: ${count}`) : ["- none"],
    ...result.reasons.length ? ["", "Thresholds crossed:", ...result.reasons.map((reason) => `- ${reason}`)] : []].join("\n")
}

/** Copies the pack's context into a session folder of the scratch, where an editor reads it. */
export async function copyContext(scratch, folder) {
  await cp(path.join(scratch, "context"), path.join(folder, "context"), { recursive: true })
}
