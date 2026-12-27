import { buildBrief } from "./build-brief.js"
import { createHash } from "node:crypto"
import { createWriteStream } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import timers from "node:timers/promises"
import { CONTEXT_NUDGE, CUT_OFF_NUDGE } from "./cut-off.js"
import { OUTAGE, OUTAGE_CONTINUE } from "./model-outage.js"
import { effortProfile } from "./effort-policy.js"
import { contextSource, generationReport } from "./generation.js"
import { dialectCurrent, thinkingEvidence, thinks } from "./output-budget.js"
import { resolveModel } from "./registry.js"
import { cli } from "./engine/index.js"
import { parseTeamCommand } from "./pause.js"
import { forwardSignals } from "./signals.js"

// A headless run (nurelcode run -- run MESSAGE): the runtime's run command answers one message and
// exits at its first idle. NurelCode passes it what a transcript needs, continues once a turn that
// idle would end on a cut-off reply, continues a turn a model outage ended for as long as the outage
// lasts, and keeps a record of the run for comparing benchmark runs (--record). A library for the
// launcher (src/cli.js).

/**
 * The runtime's run arguments with its thinking flag, so its --format json output carries the
 * model's reasoning, which the runtime leaves out by default: unless the user passed --thinking or
 * --no-thinking, or the runtime has no such flag (supported).
 */
export function runArgs(passthrough, supported) {
  if (!supported || passthrough.some((arg) => /^--(?:no-)?thinking(?:=|$)/.test(arg))) return passthrough
  return [passthrough[0], "--thinking", ...passthrough.slice(1)]
}

/**
 * One-way SHA-256 digest of a recognized positional build or `/team ...` command in a headless `run`
 * invocation, or undefined for ordinary prompts, stdin input, or deliberately quoted text.
 * Keeps raw owner prompt text out of plugin config while proving exact positional provenance.
 */
export function headlessCommandDigest(passthrough) {
  const prompt = cli.runPrompt(passthrough)
  if (!prompt || !parseTeamCommand(prompt) && !buildBrief(prompt.trim())) return undefined
  return createHash("sha256").update(prompt).digest("hex")
}

/**
 * The runtime arguments that continue a run's cut-off turn, or one a model outage ended (outcome, the
 * cut-off plugin's note of its last reply): the run's session, agent and model, its kept options, and
 * NurelCode's advice (src/cut-off.js) or its outage continue (src/model-outage.js) as the message.
 */
export function continuationArgs(args, outcome) {
  // The message, files, title and session are the first run's; its kept options carry over.
  const options = args.slice(1)
  const kept = options.flatMap((arg, index) => cli.runKept.switches.test(arg) || cli.runKept.values.some((flag) => arg.startsWith(`${flag}=`)) ? [arg]
    : cli.runKept.values.includes(arg) && options[index + 1] !== undefined ? [arg, options[index + 1]] : [])
  return [...cli.run({ agent: outcome.agent, session: outcome.sessionID }), "--model", `${outcome.providerID}/${outcome.modelID}`, ...kept,
    outcome.outage ? OUTAGE_CONTINUE : outcome.cut === "context" ? CONTEXT_NUDGE : CUT_OFF_NUDGE]
}

/**
 * Runs a headless run's turn to its end. first: how the run's process ended. The runtime's run exits
 * at its first idle, so a turn that idle ends on a cut-off reply the plugin noted as one to continue
 * is continued once, in a run of its own on the same session (runtime(args, stdin) starts one), and
 * the launch lives until it ends. A second such reply ends the launch with a message and exit code
 * 3, as does a reply the thinking watchdog reported. A reply a model outage ended
 * (src/model-outage.js) is continued in a run of its own after a wait (wait(ms)) that grows from
 * OUTAGE.firstMs to OUTAGE.maxMs, as often as the outage takes; then the turn ends as any other.
 * Resolves to how the last run ended, every reply the runs noted, and whether it continued.
 * limits: the run's ceilings (runLimits): past its wall-clock end (until) no run continues and a
 * running one is ended (limitRun), and one outage is continued at most outageTries times; either
 * ends the launch with a message and exit code 3, as first.limited (its own run ended at the limit) does.
 */
export async function continueRun(first, { runtime, outcome, args, log = (line) => process.stderr.write(`${line}\n`), wait = (ms) => timers.setTimeout(ms), limits = runLimits() }, earlier = []) {
  const replies = [...earlier, ...await runOutcomes(outcome)]
  const cut = replies.at(-1)
  const who = cut?.agent === "nurel" ? "Main" : cut?.agent
  const limitStop = (continued, detail) => {
    log(`NurelCode: the run ${detail}, so it stops here (exit code 3). Raise the limit with nurelcode run --run-minutes or --outage-tries, or ask for a smaller step.`)
    return { code: 3, signal: null, replies, continued }
  }
  if (first.limited) return limitStop(earlier.length > 0, `reached its ${limits.minutes}-minute limit`)
  // A reply the thinking watchdog stopped twice in a row (src/thinking-watch.js) is not continued.
  if (cut?.stopped === "thinking") return thinkingStop(who, log, { replies, continued: false })
  if (cut?.outage && !first.signal) {
    const tries = replies.length - replies.findLastIndex((reply) => !reply.outage) - 1
    const ms = Math.min(OUTAGE.maxMs, OUTAGE.firstMs * 2 ** (tries - 1))
    if (tries > limits.outageTries) return limitStop(earlier.length > 0, `continued ${limits.outageTries} times through one model outage (${cut.outage.code ?? cut.outage.kind}) and the model is still down`)
    if (Date.now() + ms >= limits.until) return limitStop(earlier.length > 0, `would pass its ${limits.minutes}-minute limit waiting for the model (${cut.outage.code ?? cut.outage.kind})`)
    log(`NurelCode: the model failed ${cut.agent === "nurel" ? "main" : cut.agent}'s reply (${cut.outage.code ?? cut.outage.kind}); continuing the run in ${Math.round(ms / 1000)} s, for as long as it is down (try ${tries} of ${limits.outageTries}).`)
    await wait(ms)
    await writeFile(outcome, "")
    const next = await ended(runtime(continuationArgs(args, cut), "ignore"), limits.until)
    // A continuation that noted no reply at all (its runtime did not start) is not tried again.
    if (!next.limited && !(await runOutcomes(outcome)).length) return { ...next, replies, continued: true }
    return { ...await continueRun(next, { runtime, outcome, args, log, wait, limits }, replies), continued: true }
  }
  if (first.code !== 0 || first.signal || !cut?.continue) return { ...first, replies, continued: false }
  if (Date.now() >= limits.until) return limitStop(false, `reached its ${limits.minutes}-minute limit`)
  log(cut.cut === "context" ? `NurelCode: ${who}'s reply filled the model's context; continuing it once on the compacted session.`
    : `NurelCode: ${who}'s reply hit its output limit while still thinking and did nothing; continuing it once.`)
  await writeFile(outcome, "")
  // The first run read standard input; the continuation's message is its own.
  const second = await ended(runtime(continuationArgs(args, cut), "ignore"), limits.until)
  if (second.limited) return { ...limitStop(true, `reached its ${limits.minutes}-minute limit`), replies: [...replies, ...await runOutcomes(outcome)] }
  const more = await runOutcomes(outcome)
  const again = more.at(-1)
  if (again?.stopped === "thinking") return thinkingStop(who, log, { replies: [...replies, ...more], continued: true })
  if (second.code !== 0 || second.signal || !again?.continue) return { ...second, replies: [...replies, ...more], continued: true }
  log(again.cut === "context" ? `NurelCode: ${who} filled the context again after its one continuation, so the run stops here (exit code 3). Ask for a smaller step, or give the model more context.`
    : `NurelCode: ${who} ran out of output again while thinking after its one continuation, so the run stops here (exit code 3). Ask for a smaller first step, or raise its output limit with nurelcode generation set.`)
  return { code: 3, signal: null, replies: [...replies, ...more], continued: true }
}

// A clean runtime exit can still strand workers at the first idle. Ignore
// unrelated sessions, work predating this invocation and a completed manual
// handoff. Inspect only the active records, once after all continuations.
export async function checkRunCompletion(result, workspace, limits, log = (line) => process.stderr.write(line + "\n")) {
  const session = result.replies.at(-1)?.sessionID
  if (result.code !== 0 || result.signal || !session) return result
  const { existingStore } = await import("./live-config.js")
  const store = await existingStore(workspace)
  if (!store) return result
  const started = limits.until - limits.minutes * 60000
  const pending = (await store.tasks({ activeOnly: true, readable: true })).filter((task) =>
    task.coordinator.sessionID === session && task.createdAt >= started && task.state !== "ready")
  if (!pending.length) return result
  const summary = pending.slice(0, 4).map((task) => `${task.agent} (${task.state})`).join(", ")
  log(`NurelCode: run ended with unfinished team work (exit code 3). ${summary}. Check /mission in this project before continuing.`)
  return { ...result, code: 3 }
}

// The run's end after the thinking watchdog reported a reply: its message, and exit code 3.
function thinkingStop(who, log, outcome) {
  log(`NurelCode: ${who} thought past its thinking limit without acting twice in a row (the thinking watchdog asked again once), so the run stops here (exit code 3). Ask for a smaller first step, or raise its limit with nurelcode generation set --thinking.`)
  return { code: 3, signal: null, ...outcome }
}

// How a runtime process ended, with the launcher's signals passed on to it meanwhile, and limited
// when the run's wall-clock end (until) ended it.
function ended(child, until) {
  limitRun(child, until)
  return new Promise((resolve) => {
    const unforward = forwardSignals(child)
    child.once("error", (error) => {
      unforward()
      resolve({ code: 1, signal: null, error })
    })
    child.once("close", (code, signal) => {
      unforward()
      resolve({ code, signal, ...child.limited ? { limited: true } : {} })
    })
  })
}

// A headless run's ceilings by default: its wall-clock minutes, its runtime runs and continuations
// together, and the continuations one model outage may take (backing off to OUTAGE.maxMs, about
// half an hour). A model that alternates calls or waits on a model that never returns otherwise runs
// an unattended launch forever.
export const RUN_LIMITS = Object.freeze({ minutes: 480, outageTries: 30 })

/**
 * The ceilings of a run started now: minutes and outageTries as nurelcode run --run-minutes and
 * --outage-tries give them (text, or undefined for the default), with until, its wall-clock end.
 */
export function runLimits({ minutes, outageTries } = {}, now = Date.now()) {
  const count = (value, name, fallback, max) => {
    if (value === undefined) return fallback
    const number = Number(value)
    if (!Number.isSafeInteger(number) || number < 1 || number > max) throw new Error(`Invalid --${name}; use a whole number from 1 to ${max}`)
    return number
  }
  const limits = { minutes: count(minutes, "run-minutes", RUN_LIMITS.minutes, 10080), outageTries: count(outageTries, "outage-tries", RUN_LIMITS.outageTries, 1000) }
  return { ...limits, until: now + limits.minutes * 60000 }
}

/**
 * Ends a run's runtime process at the run's wall-clock end (until): SIGTERM, then SIGKILL 10 s later
 * if it is still there; child.limited then says the limit ended it.
 */
export function limitRun(child, until) {
  if (!Number.isFinite(until)) return
  const timer = setTimeout(() => {
    child.limited = true
    child.kill("SIGTERM")
    setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL") }, 10000).unref()
  }, Math.max(0, Math.min(2147483647, until - Date.now())))
  timer.unref()
  child.once("close", () => clearTimeout(timer))
}

/**
 * Where a headless run's record goes (--record DIR): the transcript as the run prints it, written
 * while it runs (transcript.jsonl for --format json, else transcript.txt), and record.json once it
 * ends (runRecord). The folder is made if needed; an earlier run's files there are replaced.
 */
export async function openRecord(folder, args, workspace) {
  // Capture the input tree before the first turn changes it. A dirty base cannot be reproduced.
  const revision = workspace && await import("./team-worktree.js").then(async ({ runGit }) => {
    if ((await runGit(workspace, ["status", "--porcelain", "--untracked-files=no"])).length) return null
    return (await runGit(workspace, ["rev-parse", "--verify", "HEAD"])).toString().trim()
  }).catch(() => null)
  await mkdir(folder, { recursive: true })
  const transcript = createWriteStream(path.join(folder, `transcript.${cli.runJSON(args) ? "jsonl" : "txt"}`))
  return {
    transcript,
    async save(record) {
      await new Promise((resolve) => transcript.end(resolve))
      if (revision !== undefined) record = { ...record, revision }
      await writeFile(path.join(folder, "record.json"), `${JSON.stringify(record, null, 2)}\n`)
    },
  }
}

// The cut-off plugin's notes of a run's replies (src/cut-off-plugin.js), oldest first. A missing
// file has none, and a line cut short by a runtime that died while writing it is skipped.
export async function runOutcomes(file) {
  const text = await readFile(file, "utf8").catch(() => "")
  return text.split("\n").flatMap((line) => {
    try {
      return line ? [JSON.parse(line)] : []
    } catch {
      return []
    }
  })
}

/**
 * What a benchmark run is compared by, small enough to keep beside its results: the registry with
 * nothing secret in it (keys are never in it; their variables are named), main's generation
 * settings as generation show gives them, the NurelCode and runtime versions, what each model's
 * server reported at launch (context, thinking, effort; checks and limits, when the launch read
 * them), and how the run ended: its replies' finish and tokens, the last one's on its own, and
 * whether NurelCode continued it. The transcript is kept beside it as the run printed it.
 */
export function runRecord({ registry, versions, args, checks = [], limits = [], replies = [], continued = false, exitCode, at = new Date() }) {
  const models = [...new Set([registry.main, ...Object.values(registry.specialists).filter((item) => item.enabled && item.model).map((item) => item.model)].filter(Boolean))]
  const last = replies.at(-1)
  return {
    version: 1, at: at.toISOString(), versions, args,
    registry: secretFree(registry),
    generation: registry.main ? generationReport(registry, "main") : null,
    servers: models.map((reference) => {
      const selected = resolveModel(registry, reference, false)
      const profile = effortProfile(selected.provider, selected.model)
      const read = limits.find((item) => item.model === reference)
      const check = checks.find((item) => item.model === reference)
      return {
        model: reference, upstream: selected.model.id, kind: selected.provider.kind, host: new URL(selected.provider.baseURL).host,
        context: { tokens: selected.model.context ?? null, source: read?.source ?? contextSource(selected) },
        serverOutput: selected.model.serverOutput ?? null,
        thinking: { thinks: thinks(selected.model, selected.provider) ?? "unknown", from: thinkingEvidence(selected.model, selected.provider) ?? null, cap: selected.model.thinking ?? null,
          // The thinking dialect a probe found on this server and model (src/endpoints.js probeDialect).
          dialect: dialectCurrent(selected.provider, selected.model) ? { thinks: selected.model.thinkingDialect.thinks, ...(selected.model.thinkingDialect.control ? { control: selected.model.thinkingDialect.control } : {}),
            tried: selected.model.thinkingDialect.tried } : "unverified" },
        effort: profile ? { levels: profile.levels, ...(profile.recommended ? { recommended: profile.recommended } : {}), ...(profile.default ? { default: profile.default } : {}) } : null,
        ...(check ? { check: { ok: check.ok, ...(check.error ? { error: check.error } : {}), ...(check.warning ? { warning: check.warning } : {}) } } : {}),
      }
    }),
    outcome: { exitCode, continued, last: last ? { finish: last.finish, tokens: last.tokens, ...(last.cut ? { cut: last.cut } : {}), ...(last.stopped ? { stopped: last.stopped } : {}) } : null,
      replies: replies.map((reply) => ({ messageID: reply.messageID, agent: reply.agent, model: `${reply.providerID}/${reply.modelID}`, finish: reply.finish, tokens: reply.tokens, ...(reply.cut ? { cut: reply.cut } : {}), ...(reply.stopped ? { stopped: reply.stopped } : {}) })) },
  }
}

// A value with every field named like a secret replaced: the registry names keys by their
// variables (apiKeyEnv, keyEnv), but a model's request body or a header could hold one itself.
function secretFree(value) {
  if (Array.isArray(value)) return value.map(secretFree)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    /(?:api_?key|api-key|token|secret|password|passwd|authorization|cookie|credential|bearer)$/i.test(key) && !/Env$/.test(key) && typeof item === "string" ? "[removed]" : secretFree(item)]))
}
