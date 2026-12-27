import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { resolveModel } from "./registry.js"
import { TUNE_THRESHOLDS, adoptionNotices, endTune, markSuggestions, outcomeModel, readTuneSettings, readTuneState, roleModels, startTune, writeTuneSettings } from "./tune-triggers.js"
import { TUNING_ROLES, adoptHeld, heldOverlays, lookupModel, overlaysInUse, referenceModel, tuningHistory, undoOverlay } from "./tuning.js"
import { modelIdentity } from "./model-identity.js"

// nurelcode tune and its subcommands (src/cli.js): tune a model from its recorded runs (src/tune-editor.js),
// show what is in use and suggested, list the history, undo the latest adoption, and set the idle policy.
// A library for the launcher.

const USAGE = "Use tune [--model REF] [--role main|coder|reviewer] [--editor REF] [--record DIR]... [--evidence-only] [--keep], tune probe [--model REF] [--record DIR]..., tune show, tune log [--model REF], tune adopt [--model REF], tune undo [--model REF] or tune set --idle suggest|run"

/**
 * One tune command: positionals after "tune" (show, log, undo, set, or none to tune), the parsed
 * values, the registry and its file, and the workspace. Writes what it did to standard output.
 */
export async function tuneCommand(positionals, values, { registry, registryFile, workspace, write = (text) => process.stdout.write(text), progress = (text) => process.stderr.write(`${text}\n`) }) {
  const [action, extra] = positionals
  if (extra !== undefined || ![undefined, "show", "log", "probe", "adopt", "undo", "set"].includes(action)) throw new Error(USAGE)
  if (values.idle !== undefined && action !== "set") throw new Error("--idle applies to tune set")
  if (action === "set") {
    if (values.idle === undefined) throw new Error("Use tune set --idle suggest|run")
    const settings = await writeTuneSettings(registryFile, { idle: values.idle })
    return write(settings.idle === "run" ? "Idle policy: run. A suggested model is tuned in the background once nothing runs in NurelCode, from its recorded runs; paired replays use a separate idle lane. Background changes wait for nurelcode tune adopt.\n"
      : "Idle policy: suggest. Suggestions are recorded and shown; tuning runs when you run nurelcode tune.\n")
  }
  if (action === "show") return write(await showText(registryFile, registry, values.json))
  if (action === "log") {
    const history = await tuningHistory(registryFile, values.model ? targetModel(registry, values.model) : undefined)
    if (values.json) return write(`${JSON.stringify(history, null, 2)}\n`)
    return write(history.length ? `${history.map(logLine).join("\n")}\n` : "No tune has run yet.\n")
  }
  if (action === "probe") {
    const model = values.model ? targetModel(registry, values.model) : roleModel(registry, "main")
    const current = (await overlaysInUse(registryFile)).find((item) => item.model === model && item.status === "pending-probe")
    if (!current) return write(`No active tuning waits for replay for ${model}.\n`)
    const { findRecords } = await import("./tune-evidence.js")
    const { replayProbe } = await import("./tune-probe.js")
    const { runs } = await findRecords(workspace, model, values.record ?? [])
    if (await startTune(registryFile, model)) throw new Error("A tune is already running. Retry when it finishes.")
    const result = await replayProbe({ registryFile, registry, workspace, model, version: current.version, runs, progress })
      .finally(() => endTune(registryFile))
    return write(`Tuning v${current.version} for ${model}. ${probeText(result)}\n`)
  }
  if (action === "adopt") {
    const model = values.model ? targetModel(registry, values.model) : roleModel(registry, "main")
    const adopted = await adoptHeld(registryFile, model)
    if (!adopted) return write(`No tuning waits for ${model}: one made while idle waits here until you adopt it.\n`)
    return write(`Adopted tuning v${adopted.version} for ${model}, ${adopted.probe ? "replay passed" : "pending replay"}. It applies from the next session; a running NurelCode takes it up at its next reload, once nothing runs. Undo: nurelcode tune undo --model ${model}.\n`)
  }
  if (action === "undo") {
    const model = values.model ? targetModel(registry, values.model) : roleModel(registry, "main")
    const undone = await undoOverlay(registryFile, model)
    if (!undone) return write(`No tuning overlay is in use for ${model}; nothing to undo.\n`)
    return write(`${undone.damaged ? `The record of the overlay in use for ${model} could not be read, so no overlay is in use now`
      : `Undid tuning v${undone.from} for ${model}; ${undone.to ? `v${undone.to} is in use again` : "no overlay is in use now"}`}. It applies from the next session (a running NurelCode takes it up at its next reload, once nothing runs).\n`)
  }
  return runTune(values, { registry, registryFile, workspace, write, progress })
}

async function runTune(values, { registry, registryFile, workspace, write, progress }) {
  if (values.role !== undefined && !TUNING_ROLES.includes(values.role)) throw new Error(`--role is one of ${TUNING_ROLES.join(", ")}`)
  const model = values.model ? targetModel(registry, values.model) : roleModel(registry, values.role ?? "main")
  const served = roleModels(registry).get(model)?.roles ?? []
  const roles = values.role ? [values.role] : served
  if (!roles.length) throw new Error(`No role runs ${model} now: name the role to tune with --role main|coder|reviewer`)
  const editor = values.editor ?? registry.main
  resolveModel(registry, editor)
  const { findRecords } = await import("./tune-evidence.js")
  const { runs, skipped } = await findRecords(workspace, model, values.record ?? [])
  if (values.suggested) await markSuggestions(registryFile, [model], "attemptedAt").catch(() => {})
  if (!runs.length) throw new Error([`There is no recorded run of ${model} to tune from.`,
    `Record a few runs of real work first: nurelcode run --record .nurel/records/NAME -- run --format json "the task", then run nurelcode tune${values.model ? ` --model ${values.model}` : ""} again (it reads .nurel/records, or the folders --record names).`,
    ...skipped.map((reason) => `Left out: ${reason}`)].join("\n"))
  const evidence = await gatherEvidence(workspace, registry, registryFile, model)
  const scratch = await mkdtemp(path.join(tmpdir(), "nurelcode-tune-"))
  if (values["evidence-only"]) {
    const { buildEvidencePack } = await import("./tune-evidence.js")
    const { baseOverlay } = await import("./tuning.js")
    const pack = await buildEvidencePack({ scratch, registryFile, registry, workspace, model, roles, runs, skipped, base: await baseOverlay(registryFile, model), ...evidence })
    return write(`Evidence for ${model} (${pack.labels.join(", ")}; roles ${pack.roles.join(", ")}): ${path.join(scratch, "context")}\n`)
  }
  // One tune runs at a time, so tunes never pile up on the servers the user's work needs.
  const running = await startTune(registryFile, model)
  if (running) {
    await rm(scratch, { recursive: true, force: true })
    throw new Error(`A tune of ${running.model} runs now (process ${running.pid}, since ${new Date(running.at).toISOString().slice(11, 16)}); run nurelcode tune again once it ends: nurelcode tune log shows when it did.`)
  }
  progress(`Tuning ${model} for ${roles.join(", ")} from ${runs.length} recorded run${runs.length === 1 ? "" : "s"}, with ${editor} as the editor (the evidence goes to its server).`)
  const { tune } = await import("./tune-editor.js")
  // The scratch holds copies of the recorded runs, whose tool output may hold anything a tool printed:
  // it goes once the tune ends, unless --keep keeps it for a look.
  // Background changes still wait for explicit adoption after a successful replay.
  const held = Boolean(values.suggested)
  const result = await tune({ registryFile, registry, workspace, model, roles, editor, scratch, runs, skipped, ...evidence, progress, held })
    .finally(() => Promise.all([endTune(registryFile), values.keep ? undefined : rm(scratch, { recursive: true, force: true })]))
  const reference = values.model ?? roleModels(registry).get(model)?.references[0]
  const kept = values.keep ? [`The evidence and the editors' sessions: ${scratch}`] : []
  if (result.outcome === "refused") throw new Error(`${model} was not tuned: ${result.reasons.join("; ")}`)
  if (result.outcome === "kept") return write([`No change for ${model}: ${result.reasons[0]}. The overlay in use stays as it is.`, ...kept].join("\n") + "\n")
  // The user hears of this adoption here; one the idle policy ran is said at the next launch instead.
  if (!values.suggested) await adoptionNotices(registryFile, { markOnly: true }).catch(() => [])
  if (result.probe.status === "regressed") return write([`Tuning v${result.version} for ${model}. ${probeText(result.probe, held)}`, ...kept].join("\n") + "\n")
  if (held) return write([`Made tuning v${result.version} for ${model} (${result.changes.join(", ")}) and left it unapplied. ${probeText(result.probe, true)} Adopt it with nurelcode tune adopt${reference ? ` --model ${reference}` : ""}, or leave it.`,
    ...result.notes.map((note) => `  ${note}`), ...kept].join("\n") + "\n")
  return write([`Adopted tuning v${result.version} for ${model} (${result.changes.join(", ")}). ${probeText(result.probe)} It applies from the next session; a running NurelCode takes it up at its next reload, once nothing runs.`,
    `Undo: nurelcode tune undo${reference ? ` --model ${reference}` : ""}. History: nurelcode tune log.`,
    ...result.notes.map((note) => `  ${note}`),
    ...result.lesson ? [`Lesson recorded: ${result.lesson.lesson} (${result.lesson.verdict})`] : [],
    ...result.lessonRefused ? [`No lesson recorded: ${result.lessonRefused.join("; ")}`] : [],
    ...kept].join("\n") + "\n")
}

// What the editors read beside the recorded runs: the team's outcomes, the timing log's days and what
// the model's server reports about thinking continuity (src/context-strategy.js). Only what came after
// the moment the model's results count from (since: its last tune, or when it took over its name), as
// the triggers read them: a log entry names a reference, and a reference another model served before
// the swap would blame this one for that model's behaviour.
async function gatherEvidence(workspace, registry, registryFile, model) {
  const { existingStore } = await import("./live-config.js")
  const { readOutcomes } = await import("./team-outcomes.js")
  const { readTiming } = await import("./timing-log.js")
  const since = (await readTuneState(registryFile).catch(() => ({ since: {} }))).since[model] ?? 0
  const store = await existingStore(workspace).catch(() => null)
  const outcomes = (store ? await readOutcomes(store).catch(() => []) : []).filter((outcome) => outcome.endedAt > since)
  const entries = await readTiming(workspace, { days: TUNE_THRESHOLDS.days, keep: (entry) => ["model", "guard", "tool"].includes(entry.kind) && entry.at > since }).catch(() => [])
  const { continuityLines } = await import("./context-strategy.js")
  return { outcomes, entries, observations: continuityLines(registry, model, entries, outcomes.filter((outcome) => outcomeModel(registry, outcome) === model)) }
}

/** The model --model names, as its identity: a registry reference (provider/alias), or an identity the registry's models have. */
export function targetModel(registry, value) {
  if (lookupModel(registry, value)) {
    const model = referenceModel(registry, value)
    if (!model) throw new Error(`${value} has no model serving it now`)
    return model
  }
  const known = Object.entries(registry.providers).flatMap(([, provider]) => Object.values(provider.models).map((model) => modelIdentity(provider, model))).filter(Boolean)
  if (known.includes(value)) return value
  throw new Error(`${value} is neither a model alias (PROVIDER/ALIAS) nor a model identity of the registry; nurelcode list shows them`)
}

// The model a role runs: main's, or the one enabled coders or reviewers run, which must be one.
function roleModel(registry, role) {
  const models = [...roleModels(registry).values()].filter((item) => item.roles.includes(role))
  if (role === "main") {
    const selected = resolveModel(registry, registry.main, false)
    const model = modelIdentity(selected.provider, selected.model)
    if (!model) throw new Error(`${registry.main} has no model serving it now`)
    return model
  }
  if (!models.length) throw new Error(`No enabled ${role} runs a model now`)
  if (models.length > 1) throw new Error(`Enabled ${role}s run ${models.length} models (${models.map((item) => item.references[0]).join(", ")}); name one with --model`)
  return models[0].model
}

async function showText(registryFile, registry, json) {
  const [overlays, state, settings, held] = await Promise.all([overlaysInUse(registryFile), readTuneState(registryFile), readTuneSettings(registryFile), heldOverlays(registryFile)])
  const suggestions = Object.values(state.suggestions)
  if (json) return `${JSON.stringify({ overlays, held, suggestions, settings }, null, 2)}\n`
  const references = (model) => roleModels(registry).get(model)?.references.join(", ")
  return [overlays.length ? "Tuning overlays in use:" : "No tuning overlay is in use.",
    ...overlays.map((item) => `  ${item.model}${references(item.model) ? ` (${references(item.model)})` : ""}: v${item.version}, ${item.status}, adopted ${new Date(item.at).toISOString().slice(0, 16).replace("T", " ")}`),
    ...held.length ? ["Made while idle, awaiting adoption. nurelcode tune adopt --model MODEL applies one", ...held.map((item) => `  ${item.model}: v${item.version}, replay ${item.probe ?? "pending"}, made ${new Date(item.at).toISOString().slice(0, 16).replace("T", " ")}`)] : [],
    suggestions.length ? "Suggested:" : "No tuning is suggested.",
    ...suggestions.map((item) => `  ${item.model}: ${item.reasons.join("; ")}${item.attemptedAt ? " (tried while idle)" : ""}`),
    `Idle policy: ${settings.idle} (nurelcode tune set --idle suggest|run).`].join("\n") + "\n"
}

function probeText(probe, held = false) {
  if (probe.status === "regressed") return `Replay regressed on ${probe.regressions.join(", ")}. ${held ? "The candidate was rejected." : "The previous configuration was restored."}`
  if (probe.status === "passed") return `Replay passed on ${probe.tasks} recorded task${probe.tasks === 1 ? "" : "s"}.`
  return `Replay pending. ${probe.reason}.${held ? "" : " Retry with nurelcode tune probe."}`
}

function logLine(entry) {
  const at = new Date(entry.at).toISOString().slice(0, 16).replace("T", " ")
  if (entry.event === "adopted") return `${at}  ${entry.model}  adopted v${entry.version} over ${entry.parent ? `v${entry.parent}` : "none"} (${entry.status}; ${entry.roles.join(", ")}; editor ${entry.editor ?? "unknown"})`
  if (entry.event === "held") return `${at}  ${entry.model}  made v${entry.version} while idle, not applied (over ${entry.parent ? `v${entry.parent}` : "none"}; ${entry.roles.join(", ")}; editor ${entry.editor ?? "unknown"})`
  if (entry.event === "probed") return `${at}  ${entry.model}  v${entry.version}  ${probeText(entry, !entry.rolledBack)}`
  if (entry.event === "undone") return `${at}  ${entry.model}  undid v${entry.version}; ${entry.to ? `v${entry.to}` : "none"} in use`
  return `${at}  ${entry.model}  kept the overlay: ${entry.reason}`
}
