import { goalGuidance } from "./build-brief.js"
import { createHash } from "node:crypto"
import { readFile, realpath, stat } from "node:fs/promises"
import path from "node:path"
import { goalMet, loadGoal, researchActive, setUserGoal, takeCriteriaAsk, takeLedgerNotice, proposeGoalChange, applyCriterionChange, applyProjectChange, recordEvidence, recordCheckpoint, assessGoal, goalSnapshot, goalSummary, criterionChanges, criterionPriority, lessonProposals, pendingGoalChanges, projectChanges, settingProposals, goalRunClock } from "./goal.js"
import { hasPipefailEnabled, hasPipeline, needsBashSyntax, needsPipefailShell, rerunGuardRisk, resolveBashShell, resolvePipefailShell, shellLaunchError } from "./goal-recheck.js"
import { lessonSnapshots } from "./lessons.js"
import { nativeEnvironment } from "./cache-layout.js"
import { sessionInfo, showToast, transcript } from "./engine/index.js"
import { PROJECT_SETTINGS, PROPOSABLE, settingWording } from "./setting-proposals.js"
import { COMMANDS } from "./test-tiers.js"
import { DEFAULT_FINISH, finishOf } from "./finish.js"
import { AUTOMATIC, userTurn } from "./user-turn.js"
import { researchProgress } from "./team-swarm.js"
import { keeperView } from "./goal-keeper-state.js"
import { existingStore } from "./live-config.js"

const OBSERVED_BYTES = 5 * 1024 * 1024

// Goal ledger tools and hooks for the coordinator. Reads and shell runs are
// observed per session so evidence can say which file versions a reviewer read
// (bracketed by hashes before and after the read) and which commands actually ran.

// What a goal snapshot says, without its clock or its header: the same key means main already has it.
// The header names the ledger's revision, which every lesson and project setting moves though the
// snapshot shows neither. A re-run that could not conclude changes it too, so main's next message names it.
function snapshotKey(assessed) {
  return JSON.stringify([goalSnapshot(assessed, { at: new Date(0).toISOString() }).split("\n").slice(1), pendingGoalChanges(assessed).map((item) => item.id),
    assessed.criteria.map((item) => [item.id, item.state, ...item.recheck?.blocked.length ? [item.recheck.blocked.map((entry) => entry.id)] : []]), assessed.checkpoints.at(-1)?.at ?? null])
}

// A value as a literal shell word: unquoted only when purely safe characters (same as src/lock.js).
const shellWord = (value) => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`

// Warning attached when workflow_goal_record records a test or check command that the production
// guard will block from unattended re-runs (e.g. inline -c/-e code or non-local commands).
function rerunWarning(risk) {
  const inline = /code given on its command line|runs what its input gives it/.test(risk.reason)
  if (inline)
    return `Recorded, but NurelCode will block unattended re-runs of this command if its files change (${risk.reason}). Put the check in a fixed, inspectable project script (for example \`python3 scripts/check.py\` or \`node scripts/check.mjs\`), run it with bash, and record that run (naming this evidence in replaces) so unattended re-runs work.`
  return `Recorded, but NurelCode will block unattended re-runs of this command if its files change (${risk.reason}), because it re-runs only local checks; run it yourself with bash and record the result if its files change.`
}

// Text over a tool's limit, cut at a word boundary, with the note that says so: a request refused
// for length costs a whole model request at a large context, and these texts read fine shortened.
function clipped(value, limit, label) {
  if (typeof value !== "string" || value.length <= limit) return { text: value }
  const head = value.slice(0, limit - 1)
  const space = head.lastIndexOf(" ")
  const text = `${(space > limit * 0.8 ? head.slice(0, space) : head).trimEnd()}…`
  return { text, note: `${label} was ${value.length} characters, over its limit of ${limit}; it was cut to ${text.length}.` }
}

export function goalTools(input, options) {
  const workspace = options.workspace
  // The goal snapshot key main last received, per session; sessions woken since the user last wrote.
  const shown = new Map()
  const woken = new Set()
  const coordinator = options.coordinator ?? "nurel"
  const reads = new Map()
  const runs = new Map()
  const pending = new Map()
  const starts = new Map()
  // Chat agents talk in the coordinator's session and share its goal ledger.
  const leads = [coordinator, ...(options.chatAgents ?? [])]
  // Sessions a lead wrote in, learned from their messages: the system prompt hook is told the
  // session but not its agent, and a coder's or the title helper's prompt gets no lessons.
  const leadSessions = new Set()
  // The user's first words in each lead session this process saw: main's lessons are chosen for them,
  // once, when the session's first request freezes them.
  const openings = new Map()
  const lessons = lessonSnapshots(workspace, { registry: options.registry })
  const only = (context) => { if (!leads.includes(context.agent)) throw new Error(`Only the ${coordinator} coordinator or a chat agent can use the goal ledger`) }
  // A short note for the user, who never has to act on it: each change can be undone in /lessons, a
  // criterion change in /goal.
  const notice = (title, change, where = "/lessons", variant = "info") => void showToast(input.client, { title, message: `${change.id} ${change.wording} · undo in ${where}`, variant, duration: variant === "info" ? 6000 : 12000 })
  const status = async (detail) => {
    const assessed = await assessGoal(workspace, await loadGoal(workspace))
    const store = assessed.goal && await existingStore(workspace)
    const met = goalMet(assessed.criteria)
    const hold = assessed.completionHold
    const tasks = (!met || hold) && store && await store.tasks()
    const investigations = tasks && assessed.goal.relentless?.research ? researchProgress(assessed, tasks) : undefined
    const keeper = tasks && await keeperView(store, assessed, tasks).then((record) => record && {
      state: record.paused ? "paused" : record.pending ? "waiting" : record.attention ? "needs attention" : "watching",
      idleRounds: record.idleRounds, note: record.note,
      ...record.run && assessed.goal?.relentless && { automaticTurns: record.run.used, tokens: record.run.tokens,
        ...assessed.goal.relentless.tokenBasis === "uncached" && { excludedCacheReads: record.run.cacheRead },
        feedback: record.run.feedback?.summary },
    }, () => ({ state: "unavailable", note: "Goal keeper state cannot be read. Restore its record before continuing." }))
    if (!detail) return { ...compactStatus(assessed), ...investigations && { investigations }, ...hold ? { completionHold: hold } : {}, ...keeper ? { keeper } : {} }
    // Lesson and setting proposals from before they applied at once, still waiting for the user.
    const waiting = [...lessonProposals(assessed), ...settingProposals(assessed)].map((item) => ({ id: item.id, wording: item.wording }))
    return {
      snapshot: goalSnapshot(assessed), goal: assessed.goal, ...investigations && { investigations }, ...hold ? { completionHold: hold } : {},
      ...keeper ? { keeper } : {},
      // The sources that decide each state come first (failing, stale, unverified), with their commands and files.
      criteria: assessed.criteria.map((item) => ({ id: item.id, rev: item.rev, text: item.text, state: item.state, ...item.plan ? { plan: true } : {}, ...(item.stale?.length ? { stale: item.stale } : {}), ...(item.unknown?.length ? { unknown: item.unknown } : {}),
        sources: (item.sources ?? []).slice(0, 8).map((source) => ({ ...source, summary: source.summary.slice(0, 300) })), ...((item.sources?.length ?? 0) > 8 ? { moreSources: item.sources.length - 8 } : {}) })),
      proposals: pendingGoalChanges(assessed), checkpoints: assessed.checkpoints.slice(-3),
      // Main's latest criterion changes, lessons and project settings, newest first: undone means the user took one back.
      changes: latestChanges(assessed, 8).map((item) => ({ id: item.id, wording: item.wording, status: item.status })),
      ...waiting.length ? { waiting } : {},
    }
  }
  const tools = {
    workflow_goal_status: {
      description: "Show the confirmed goal, each acceptance criterion's live state (open, met, failing, stale with changed files, unknown) with failing and stale ones first, pending goal proposals, your latest lessons and project settings (and any the user undid), and the latest checkpoint. Use it to re-orient and before reporting completion.",
      async execute(args, context) {
        only(context)
        // The runtime hands arguments over unchecked: the flag may arrive as text.
        return JSON.stringify(await status(args?.detail === true || args?.detail === "true"))
      },
    },
    workflow_goal_plan: {
      description: "Keep the criteria current: add (text, optional priority), revise (criterion, text or priority) and drop (criterion) apply at once to your own criteria (undoable). Stale needs a re-run, not a revise. The goal is the user's: goal (statement, criteria, optional constraints and non_goals) applies at once, provisional, when none is set; replacing it, finish, abandon and changes to a criterion they accepted wait for them; continue meanwhile. A criterion is main (the default) or secondary: while a main criterion is unmet the team runs at most one task for secondary or side work. Always give a reason.",
      async execute(args, context) {
        only(context)
        // A model adding a criterion often puts its wording in criterion (the id field for revise and
        // drop); accept that rather than refusing a valid proposal with a confusing error.
        const wording = args.text ?? (args.action === "add" && typeof args.criterion === "string" && !/^C\d+$/i.test(args.criterion.trim()) ? args.criterion : undefined)
        const payload = { goal: { statement: args.statement, criteria: args.criteria, constraints: args.constraints, nonGoals: args.non_goals },
          add: { text: wording, priority: args.priority }, revise: { criterion: args.criterion, text: args.text, priority: args.priority }, drop: { criterion: args.criterion },
          level: { criterion: args.criterion, finish: args.level } }[args.action] ?? {}
        const given = Object.fromEntries(Object.entries(payload).filter(([, value]) => value !== undefined))
        if (args.action === "level") await requireUserChoice(context, args.reason, args.level)
        if (["add", "revise", "drop", "level"].includes(args.action)) {
          // Made in a turn the user's own message began, it is their direction (src/goal.js goalMovedAt).
          const asked = args.action !== "level" && await userTurn(input.client, input.directory ?? workspace, context)
          const change = await applyCriterionChange(workspace, { action: args.action, payload: given, reason: args.reason, by: context.agent, ...asked ? { asked } : { automatic: Boolean(context.messageID || woken.has(context.sessionID)) },
            ...context.callID ? { call: `${context.sessionID}/${context.messageID}/${context.callID}` } : {} }).catch((error) => {
            // A damaged change history was set aside: the user hears of it, without having to act.
            if (error.historyReset) void showToast(input.client, { title: "Goal history set aside", message: "Older goal change history was damaged and set aside; retries from before cannot be recognised. Details: /goal", variant: "warning", duration: 12000 })
            throw error
          })
          if (change.status === "pending") return JSON.stringify({ proposal: change.id, status: "pending",
            next: `${change.payload.criterion} is part of the user's contract: rewording, dropping or demoting it changes the goal's scope, so it awaits the user in /goal (or nurelcode goal accept ${change.id}). Continue meanwhile.` })
          // A retried call after a lost reply finds its first result: one change, one toast.
          if (!change.repeated) notice(change.action === "drop" && criterionPriority(change.undo.before) === "main" ? `Main dropped main criterion ${change.payload.criterion}`
            : change.action === "level" ? "Main recorded your finish level" : "Main changed the goal's plan", change, "/goal", change.action === "drop" ? "warning" : "info")
          return JSON.stringify({ applied: change.id, ...change.payload.criterion ? { criterion: change.payload.criterion, rev: change.undo.after.rev } : { finish: change.undo.after.finish }, ...change.status === "undone" ? { status: "undone by the user" } : {},
            next: `Applied now. ${change.action === "level" ? "Tasks admitted from now on take it; running ones keep theirs. It never reopens a met criterion: more work needs the user's request, as a criterion added or revised. " : ""}The user sees it in /goal and may undo it there (or nurelcode goal undo ${change.id}); workflow_goal_status shows if they did.` })
        }
        const automatic = context.messageID ? !await userTurn(input.client, input.directory ?? workspace, context) : woken.has(context.sessionID)
        const proposal = await proposeGoalChange(workspace, { action: args.action, payload: given, reason: args.reason, by: context.agent, automatic })
        if (proposal.provisional) {
          void showToast(input.client, { title: "Provisional goal", message: `Main set a provisional goal ${proposal.goal} from your request; confirm, edit or undo it in /goal`, variant: "info", duration: 12000 })
          return JSON.stringify({ applied: proposal.id, goal: proposal.goal, provisional: true, criterionIDs: proposal.criterionIDs,
            next: `Applied now as a provisional goal: its criteria are your plan, so sign the plan against them with workflow_plan_set and continue. IDs follow your criteria in order. Each workflow_task_start requires serves set to one matching ID, even for a provisional goal. The user confirms, edits or undoes it in /goal; finishing it needs their confirmation first.` })
        }
        if (args.action === "goal" && proposal.goal) return JSON.stringify({ proposal: proposal.id, status: "pending", activeGoal: proposal.goal,
          next: `Goal ${proposal.goal} and its constraints still apply. Explain the proposed change and how to accept ${proposal.id} in /goal. Continue only work compatible with the active goal. Before changing engines or starting replacement work, verify acceptance with workflow_goal_status. Evidence for the old build cannot verify a different one.` })
        return JSON.stringify({ proposal: proposal.id, status: "pending", next: `Awaiting the user's confirmation in /goal (or nurelcode goal accept ${proposal.id}). Continue with the current goal meanwhile.` })
      },
    },
    workflow_lesson_propose: {
      description: `Add a project lesson, a working rule later sessions and tasks should know (a command that must be run a certain way, a trap a reviewer found); one longer than 400 characters is cut. It applies at once to main's next session and new tasks; the user may undo it in /lessons. A lesson is never a permission: when an agent could do something it must not, tell the user it is a missing permission instead of writing a rule. Each prompt gets only so many lessons, those whose tags match its paths or words first; workflow_lessons finds the rest. When the lessons are full it is refused: add one lesson that merges several, listing their ids in replaces. Goal changes go to workflow_goal_plan.`,
      async execute(args, context) {
        only(context)
        // A lesson is one line: line breaks join it, and a long one is cut, which the user sees in
        // /lessons and may undo.
        const lesson = clipped(typeof args.text === "string" ? args.text.replace(/\s*[\r\n]+\s*/g, " ").trim() : args.text, 400, "The lesson")
        const change = await applyProjectChange(workspace, { action: "lesson", payload: { text: lesson.text, roles: args.roles, tags: args.tags, replaces: args.replaces }, reason: args.why, by: context.agent, registry: options.registry })
        notice("Main added a lesson", change)
        return JSON.stringify({ applied: change.id, lesson: change.undo.lesson, ...lesson.note ? { note: lesson.note } : {},
          next: "Main's next session and new tasks get it. The user may undo it in /lessons; workflow_goal_status shows if they did." })
      },
    },
    workflow_team_propose: {
      description: `Set one of this project's test settings when it blocks the work: the setup a task checkout needs before its tests, build output the checks must allow (artifacts), a test or check command, the serve command for review screenshots, the app's overlays scene-only screenshots miss, the app's debug report screenshots attach (probe). It is saved at once to this project's .nurel/testing.json (whose setup replaces team.worktreeSetup here) and new tasks use it; the user may undo it in /lessons. production.* sets its production hosts, URLs, live paths, services and health checks (.nurel/production.json) the same way. Settings for every project (team.*) are the user's: main never changes them.`,
      async execute(args, context) {
        only(context)
        if (args.setting === "testing.finish") await requireUserChoice(context, args.reason, args.value)
        const change = await applyProjectChange(workspace, { action: "setting", payload: { setting: args.setting, value: args.value, paths: args.paths }, reason: args.reason, by: context.agent, registry: options.registry })
        notice("Main changed a project setting", change)
        // A changed test command reaches running tasks too (src/team-test-tiers.js effectiveTesting): main
        // once cancelled a task only to get its fixed command to the gate.
        const command = COMMANDS.includes(PROPOSABLE[change.payload.setting].key)
        return JSON.stringify({ applied: change.id, set: settingWording(change.payload), ...change.payload.setting !== args.setting ? { saved_as: change.payload.setting } : {},
          next: `New tasks use it${command ? ", and a running task that froze another command runs this one from its next merge-gate check, which its log and your inbox note, so no task needs restarting for it" : ""}. The user may undo it in /lessons; workflow_goal_status shows if they did.` })
      },
    },
    workflow_goal_record: {
      description: "Record evidence for an acceptance criterion or a progress checkpoint. Give criterion, kind, summary and files. Run a test/check alone in bash and cite that exact command. For manual/review, name files inspected with read or give the reviewing child task_id. Stale or failing clears when that check passes again, or when one checking the same names it in replaces. Checkpoint: summary, next, blockers. A longer summary is cut.",
      async execute(args, context) {
        only(context)
        const summary = clipped(args.summary, args.type === "checkpoint" ? 1000 : 2000, "The summary")
        const noted = (recorded, ...extras) => {
          const note = [summary.note, ...extras].filter(Boolean).join(" ")
          return JSON.stringify(note ? { ...recorded, note } : recorded)
        }
        if (args.type === "checkpoint") return noted(await recordCheckpoint(workspace, { summary: summary.text, next: args.next, blockers: args.blockers, by: context.agent }))
        if (args.type !== "evidence") throw new Error("type must be evidence or checkpoint")
        const child = args.task_id ? await childSession(args.task_id, context) : undefined
        const observations = args.task_id ? reads.get(args.task_id) : reads.get(context.sessionID)
        const root = await realpath(workspace)
        const command = typeof args.command === "string" ? args.command.trim() : undefined
        // An interrupted retry cannot inherit a previous pass of the same command.
        const last = command && ["test", "check"].includes(args.kind) ? runs.get(context.sessionID)?.findLast((item) => item.command === command) : undefined
        const run = Number.isInteger(last?.exit) ? last : undefined
        // A pipeline exits with its last stage's code: npm test 2>&1 | tail -30 exits 0 when the tests
        // fail. A | outside quotes that is no ||, without pipefail enabled in scope, makes the run no result.
        if (run && hasPipeline(command) && !hasPipefailEnabled(command))
          throw new Error(`"${clip(command, 120)}" is a pipeline: its exit code is its last stage's (exit ${run.exit}), not the check's, so the run shows neither a pass nor a failure. Run the check again without the pipe, from a project script, or with set -o pipefail as the first command and only plain commands after it (for example: set -o pipefail; cd dir && npm test 2>&1 | tail -20), and record that run.`)
        if (command && ["test", "check"].includes(args.kind) && needsBashSyntax(command) && !await resolveBashShell(options.shells))
          throw new Error(`"${clip(command, 120)}" uses Bash-specific syntax, and no verified Bash shell is available here. Move the check into an inspectable project script and record that run.`)
        if (command && ["test", "check"].includes(args.kind) && needsPipefailShell(command) && !await resolvePipefailShell(options.shells))
          throw new Error(`"${clip(command, 120)}" needs a shell with verified pipefail support (such as bash), which is not available here. Run the check without a pipe or put it in a project script and record that run.`)
        if (run?.workdir) {
          const runDir = await realpath(path.resolve(root, run.workdir)).catch(() => path.resolve(root, run.workdir))
          if (runDir !== root) {
            const rel = path.relative(root, runDir)
            const target = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : run.workdir
            const cdTarget = target.startsWith("-") ? `-- ${shellWord(target)}` : shellWord(target)
            throw new Error(`"${clip(command, 120)}" ran with bash workdir "${target}", not the workspace root, so unattended re-runs would run in the wrong directory. Run it from the workspace root with \`cd ${cdTarget} && ${command}\` (or an explicit path) and record that run.`)
          }
        }
        const launch = run ? shellLaunchError(run.exit) : undefined
        if (launch)
          throw new Error(`"${clip(command, 120)}" did not run: ${launch}, so it proves neither a pass nor a failure. Fix the missing executable, PATH, or permissions (or run the check in its setup environment) and record that run; existing evidence was left unchanged.`)
        const supplied = args.files ?? (args.task_id ? [...(observations?.keys() ?? [])] : [])
        // The acceptance steps themselves are part of what the observed run
        // proved. Changing them must invalidate old evidence too.
        if (!Array.isArray(supplied) || supplied.some((file) => typeof file !== "string" || !file.trim()))
          throw new Error("files must be a list of at most 50 workspace paths")
        const inputs = run?.exit === 0 ? await acceptanceInputs(root, command) : []
        const paths = [...supplied, ...inputs.filter((file) => !supplied.some((item) => relative(root, item) === file))]
        if (paths.length > 50) throw new Error("files must be a list of at most 50 workspace paths")
        if (inputs.length && !supplied.some((item) => !inputs.includes(relative(root, item))))
          throw new Error(`Include the implementation files exercised by ${command} so changes trigger a recheck.`)
        const files = await Promise.all(paths.map(async (file) => {
          // An observed run binds files to the run itself: a later read shows what was
          // inspected, not what the test exercised.
          if (run) return await runManifest(root, file, run.clock) ?? file
          const seen = observations?.get(relative(root, file))?.at(-1)
          return seen ? { path: relative(root, file), readAt: seen.at, sha256: seen.sha256, provenance: seen.provenance, ...(seen.range ? { range: seen.range } : {}) } : file
        }))
        const outcome = run ? (run.exit === 0 ? "pass" : "fail") : args.outcome
        if (run && args.outcome && args.outcome !== outcome) {
          const base = `The observed run of "${command}" exited ${run.exit}; record outcome ${outcome}`
          if (run.exit === 0) throw new Error(base)
          throw new Error(`${base}. Observed checks pass only on exit 0. If this command exits non-zero by design to report findings that satisfy the criterion, run a local, inspectable verifier script that validates the expected report and required coverage and exits 0 only when the criterion passes, then record that observed run for the same criterion revision and files (naming any replaced evidence in replaces).`)
        }
        // Bind the result to the criterion wording in effect when the run or review happened.
        const ledger = await loadGoal(workspace)
        const criterion = ledger.criteria.find((item) => item.id === args.criterion)
        const readsAt = files.flatMap((file) => file.readAt ? [Date.parse(file.readAt)] : [])
        const observedAt = run?.startedAt ?? child?.createdAt ?? (outcome === "pass" && readsAt.length ? Math.min(...readsAt) : undefined)
        // A run or review that began before this goal or criterion existed cannot support it.
        const rev = criterion && observedAt ? revisionAt(criterion, observedAt) : criterion?.rev
        if (criterion && observedAt && (rev === undefined || Date.parse(ledger.goal.createdAt) > observedAt))
          throw new Error(`This ${run ? "run" : "review"} started before goal ${ledger.goal.id}'s criterion ${criterion.id} was created, so it cannot support it. ${run ? "Run the check again." : "Use read again on every cited file after creating the criterion, then record the result. Shell output does not refresh a manual review."}`)
        // A claim alone must never close task admission. Failures and checkpoints can
        // still report a blocker before any project files exist.
        if (outcome === "pass" && !run) {
          if (researchActive(ledger.goal) && args.absent?.length)
            throw new Error("Research absent paths need an observed check. For missing behavior inside a file, omit absent, cite the inspected file in files and explain the missing behavior in summary.")
          if (["test", "check"].includes(args.kind))
            throw new Error("No matching bash result in this session. Run the check from the workspace root and give its exact command.")
          if (!readsAt.length)
            throw new Error("A manual or review pass needs a file inspected with read for this criterion revision in this session or the named child review. Give its path in files. For a result without files, use an observed check or record progress as a checkpoint.")
        }
        const recorded = await recordEvidence(workspace, {
          goal: ledger.goal?.id, ...(criterion ? { rev } : {}),
          criterion: args.criterion, kind: args.kind, outcome, summary: summary.text, ...(command ? { command } : {}), files, ...(args.absent ? { absent: args.absent } : {}),
          ...(args.replaces ? { replaces: args.replaces, replaceReason: args.replace_reason } : {}),
          source: run ? "observed" : "attested", ...(run ? { observed: { tool: "bash", callID: run.callID, exit: run.exit } } : {}), by: context.agent,
        })
        const blocked = command && ["test", "check"].includes(args.kind) ? await rerunGuardRisk(root, options.registry, command) : undefined
        return noted(recorded, blocked ? rerunWarning(blocked.risk) : undefined)
      },
    },
  }
  // A finish level is the user's choice alone (src/finish.js): main records one only with reason citing
  // the user's own words, quoted ("polish the face for the demo") or whole: at least 12 characters of
  // one of their recent messages that name the level it records. Their messages are read from the
  // runtime, so a restart forgets nothing; NurelCode's wakes and synthetic notes are never their words.
  // The user's own Set finish level needs none of this. Refused otherwise, saying what to do instead.
  const requireUserChoice = async (context, reason, level) => {
    // Null removes a criterion's override in the ledger; main's schema offers only explicit levels.
    if (level === null) throw new Error("Main records only ship, solid or polish, quoting the user's choice. To make a criterion follow the goal's finish level again, the user chooses Same as the goal in /finish-level.")
    // A missing or unknown level is refused by the change itself, saying which levels there are.
    if (!/^[a-z]+$/.test(level ?? "")) return
    const normal = (text) => String(text ?? "").toLowerCase().replace(/[\s"“”]+/g, " ").replace(/^[\s.,;:!?]+|[\s.,;:!?]+$/g, "")
    const page = await transcript.messagePage(input.client, { sessionID: context.sessionID, directory: input.directory ?? workspace, limit: 50 }).catch(() => undefined)
    // Each message whole, its own words only: a quote never spans two messages.
    const said = (page?.messages ?? []).filter((message) => message.info?.role === "user")
      .map((message) => normal((message.parts ?? []).filter((part) => part.type === "text" && !part.synthetic && !AUTOMATIC.test(part.text.trimStart())).map((part) => part.text).join(" ")))
    const quoted = [...String(reason ?? "").matchAll(/["“]([^"“”]+)["”]/g)].map((match) => match[1])
    const cited = (quoted.length ? quoted : [reason]).map(normal).filter((text) => text.length >= 12 && new RegExp(`\\b${level}`).test(text))
    if (cited.some((quote) => said.some((text) => text.includes(quote)))) return
    throw new Error(`A finish level is the user's choice: record only one they chose, with reason quoting at least 12 characters of one of their messages in this conversation that name it, such as "polish the face for the demo". ${page ? `No recent message of theirs holds such words naming ${level}.` : "Their messages could not be read just now; try again."} If they have not chosen one, ask them; they can also set it themselves with /finish-level.`)
  }
  // A toast for the user, never in the way of a message's admission.
  const toast = (body) => Promise.resolve().then(() => input.client.tui.showToast({ body })).catch(() => {})
  const childSession = async (taskID, context) => {
    const child = await sessionInfo(input.client, taskID).catch(() => undefined)
    if (child?.parentID !== context.sessionID) throw new Error(`task_id ${taskID} is not a child session of this coordinator`)
    return child
  }
  return {
    tools,
    // A summary replaces the messages that carried the last snapshot, and its anchor block leaves the
    // ledger out of the user's words, so the next message carries the snapshot again, changed or not.
    compacting(sessionID) {
      shown.delete(sessionID)
    },
    // A new coordinator message gets a frozen snapshot stored with the message
    // itself, so history never changes and resumes replay identical text.
    async admit(turn, message) {
      if (!leads.includes(turn.agent) || message.role !== "user") return
      leadSessions.add(turn.sessionID)
      if (leadSessions.size > 256) leadSessions.delete(leadSessions.values().next().value)
      // A council member or /btw fork runs as main's agent, but its turns are not main's: it must not
      // take main's one-time ledger notice or criteria ask (src/orchestration-plugin.js digest). It keeps
      // its lessons above, so its system prompt stays main's. A store that cannot say counts as main's.
      if (await existingStore(workspace).then((store) => store?.isCouncil(turn.sessionID)).catch(() => false)) return
      // TUI plugin slash callbacks have no arguments, so a literal /goal statement
      // arrives as a normal user message; do not register a server template,
      // which expands shell snippets in arguments before any plugin hook runs. The
      // inline-commands plugin, loaded first, sets that goal and refuses the message,
      // so it never gets here; this serves a launch without that plugin.
      const statement = message.parts.find((part) => part.type === "text" && !part.synthetic)?.text?.match(/^\/goal[ \t\r\n]+([\s\S]*)$/)?.[1]
      const refused = statement === undefined ? undefined
        : await setUserGoal(workspace, statement, turn.sessionID).then(() => undefined, (error) => error instanceof Error ? error.message : String(error))
      if (refused) {
        message.addText(`The user's /goal command was not applied: ${refused}. The goal is unchanged. Ask the user for a valid goal statement.`)
        // A rejected command stays in the transcript, with a frozen explanation.
        // Never let notification delivery block admission or print a hook stack.
        toast({ title: "Goal unchanged", message: refused, variant: "error", duration: 6000 })
        return
      }
      // The user's own words among NurelCode's frequent wakes ([Team] mail, [Council], [Bridge]):
      // a local model took a "how goes it?" for one more wake and answered with housekeeping. Team and
      // council wakes arrive as synthetic text, never as the user's words.
      const words = message.parts.find((part) => part.type === "text" && !part.synthetic)?.text?.trimStart() ?? ""
      const automatic = AUTOMATIC.test(words) || !words && message.parts.some((part) => part.type === "text" && part.synthetic && AUTOMATIC.test(part.text.trimStart()))
      const afterWakes = !automatic && woken.has(turn.sessionID)
      automatic ? woken.add(turn.sessionID) : woken.delete(turn.sessionID)
      if (woken.size > 64) woken.delete(woken.values().next().value)
      if (words && !automatic && !openings.has(turn.sessionID)) {
        openings.set(turn.sessionID, words)
        if (openings.size > 256) openings.delete(openings.keys().next().value)
      }
      if (words && afterWakes) message.addText("[The user typed this message themselves: answer it directly first, in plain words (a question gets an answer, such as a short status), then continue the team's work.]")
      // A goal the user set asks main for criteria once: with this message, unless a wake already did.
      // A damaged ledger set aside since is told once: to main with this message, and to the user by a toast.
      const notice = await takeLedgerNotice(workspace).catch(() => undefined)
      if (notice) {
        message.addText(notice.main)
        toast({ title: "Goal ledger set aside", message: notice.user, variant: "warning", duration: 12000 })
      }
      const goal = await takeCriteriaAsk(workspace, turn.sessionID).catch(() => undefined)
      const assessed = await loadGoal(workspace).then((ledger) => assessGoal(workspace, ledger)).catch((error) => error)
      // The snapshot comes again only when the goal changed: an identical one on every wake buried
      // the user's messages and grew the prompt for nothing.
      const key = assessed instanceof Error ? undefined : snapshotKey(assessed)
      const repeated = key !== undefined && shown.get(turn.sessionID) === key
      if (key !== undefined) { shown.delete(turn.sessionID); shown.set(turn.sessionID, key); if (shown.size > 64) shown.delete(shown.keys().next().value) }
      const snapshot = assessed instanceof Error ? `[Goal ledger unavailable: ${assessed.message}]` : repeated ? "" : goalSnapshot(assessed)
      const text = goal ? `The user set goal ${goal.id}: ${goal.statement}\nIt has no acceptance criteria yet: add 1-5 measurable acceptance criteria with workflow_goal_plan (action add), then continue. They apply at once; the user sees them in /goal and may undo them.${goalGuidance(goal)}${snapshot ? `\n\n${snapshot}` : ""}` : snapshot
      if (text) message.addText(text)
    },
    // The session's frozen project map and lessons join main's system prompt, ahead of the environment block that
    // the cache layout keeps last (src/cache-layout.js).
    async system(hook, output) {
      if (!leadSessions.has(hook.sessionID) || typeof output.system?.[0] !== "string") return
      const text = await lessons.take(hook.sessionID, { prompt: openings.get(hook.sessionID) })
      if (!text) return
      const source = output.system[0]
      const found = nativeEnvironment(source, input)
      output.system[0] = found ? `${source.slice(0, found.start)}${text}\n\n${source.slice(found.start)}` : `${source}\n\n${text}`
    },
    async before(call, output) {
      if (call.tool === "bash") {
        const shell = transcript.shellCommand(call.tool, output.args)
        const workdir = shell?.workdir?.trim() || undefined
        starts.set(call.callID, { at: Date.now(), clock: await goalRunClock(workspace).catch(() => undefined), ...(workdir ? { workdir } : {}) })
        if (starts.size > 1000) starts.delete(starts.keys().next().value)
        return
      }
      if (call.tool !== "read" || typeof output.args?.filePath !== "string") return
      const file = await observedFile(workspace, output.args.filePath)
      if (!file) return
      const range = output.args.offset !== undefined || output.args.limit !== undefined ? { offset: output.args.offset ?? 1, limit: output.args.limit } : undefined
      pending.set(call.callID, { sessionID: call.sessionID, ...file, before: await digest(file.absolute), range })
      if (pending.size > 1000) pending.delete(pending.keys().next().value)
    },
    async after(call, output) {
      const shell = transcript.shellCommand(call.tool, call.args)
      if (shell) {
        const started = starts.get(call.callID)
        starts.delete(call.callID)
        const workdir = shell.workdir?.trim() || started?.workdir
        const list = [...(runs.get(call.sessionID) ?? []), { callID: call.callID, command: shell.command.trim(), exit: output.interrupted || output.error || output.metadata?.interrupted ? undefined : output.metadata?.exit,
          ...(workdir ? { workdir } : {}), startedAt: started?.at ?? Date.now(), clock: started?.clock, at: new Date().toISOString() }].slice(-200)
        remember(runs, call.sessionID, list)
        return
      }
      const read = call.tool === "read" ? pending.get(call.callID) : undefined
      if (!read) return
      pending.delete(call.callID)
      if (output.error || output.interrupted || transcript.toolFailed(call.tool, output)) return
      const after = await digest(read.absolute)
      // Equal hashes bracket the read; they do not prove which bytes it returned.
      const provenance = read.before === null && after === null ? "too-large" : read.before && read.before === after ? "read-bracketed" : "uncertain"
      const sessions = reads.get(read.sessionID) ?? new Map()
      sessions.set(read.relative, [...(sessions.get(read.relative) ?? []), { sha256: after ?? read.before ?? null, provenance, ...(read.range ? { range: read.range } : {}), callID: call.callID, at: new Date().toISOString() }].slice(-5))
      if (sessions.size > 500) sessions.delete(sessions.keys().next().value)
      remember(reads, read.sessionID, sessions)
    },
  }
}

// What workflow_goal_status says by default: each criterion's id, state and wording in short, the
// ones that need work first (failing, stale, unverified, open, then met; main before secondary),
// what awaits the user and the latest checkpoint. The evidence behind each state, whole proposals
// and older checkpoints come with detail: true.
function compactStatus(assessed) {
  const order = { failing: 0, stale: 1, unverified: 2, open: 3, met: 4 }
  const summary = goalSummary(assessed)
  const files = (list) => (list ?? []).slice(0, 3).map((file) => `${file.path} ${file.conflict ?? file.reason}`)
  const checkpoint = assessed.checkpoints.at(-1)
  const changes = latestChanges(assessed, 5)
  // Lesson and setting proposals from before they applied at once, still waiting for the user.
  const waiting = [...lessonProposals(assessed), ...settingProposals(assessed)]
  return {
    goal: assessed.goal && { id: assessed.goal.id, statement: assessed.goal.statement, ...summary.goal.swarm && { swarm: true }, ...summary.goal.research && { research: true },
      ...summary.goal.relentless && { relentless: summary.goal.relentless },
      ...assessed.goal.constraints?.length ? { constraints: assessed.goal.constraints } : {},
      ...assessed.goal.nonGoals?.length ? { nonGoals: assessed.goal.nonGoals } : {}, ...assessed.goal.provisional ? { provisional: true } : {},
      ...finishOf(assessed.goal) === DEFAULT_FINISH ? {} : { finish: finishOf(assessed.goal) } }, revision: assessed.revision,
    met: `${summary.met}/${summary.total}`,
    criteria: assessed.criteria.filter((item) => item.state !== "dropped")
      .sort((a, b) => order[a.state] - order[b.state] || (criterionPriority(a) === "main" ? 0 : 1) - (criterionPriority(b) === "main" ? 0 : 1))
      .map((item) => ({ id: item.id, state: item.state, ...criterionPriority(item) === "secondary" ? { priority: "secondary" } : {}, ...item.plan ? { plan: true } : {},
        // A criterion's own finish level, when it has one.
        ...item.finish ? { finish: item.finish } : {}, text: clip(item.text, 100),
        ...item.stale?.length || item.unknown?.length ? {
          refresh: item.sources.filter((source) => ["stale", "unverified"].includes(source.state)).slice(0, 3)
            .map((source) => ({ id: source.id, kind: source.kind, ...source.recheck ? { recheck: source.recheck } : {} })),
        } : {},
        ...item.failing?.length ? { failing: item.failing } : {}, ...item.stale?.length ? { stale: files(item.stale) } : {}, ...item.unknown?.length ? { unverified: files(item.unknown) } : {} })),
    ...summary.pending.length ? { proposals: summary.pending.map((item) => ({ id: item.id, action: item.action, text: item.text })) } : {},
    ...changes.length ? { changes: changes.map((item) => ({ id: item.id, wording: clip(item.wording, 120), status: item.status })) } : {},
    ...waiting.length ? { waiting: waiting.map((item) => ({ id: item.id, wording: clip(item.wording, 120) })) } : {},
    ...checkpoint ? { checkpoint: { at: checkpoint.at, summary: clip(checkpoint.summary, 200), ...checkpoint.next ? { next: clip(checkpoint.next, 120) } : {} } } : {},
    more: assessed.criteria.some((item) => ["stale", "unverified"].includes(item.state))
      ? "Use detail: true for exact commands and file lists. Repeat the same checks after edits. For equivalent coverage under a different command, record replaces and replace_reason."
      : "detail: true adds each criterion's evidence sources, the full proposals and the last three checkpoints.",
  }
}

// Main's criterion changes, lessons and project settings, newest first.
function latestChanges(assessed, count) {
  return [...criterionChanges(assessed), ...projectChanges(assessed)].sort((a, b) => Number(b.id.slice(1)) - Number(a.id.slice(1))).slice(0, count)
}

function clip(text, length) {
  const value = String(text ?? "")
  return value.length <= length ? value : `${value.slice(0, length - 1)}…`
}

// The revision in effect at a moment, or undefined if the criterion did not exist yet.
function revisionAt(criterion, time) {
  const moment = typeof time === "number" ? time : Date.parse(time)
  return (criterion.revisions ?? []).filter((item) => Date.parse(item.at) <= moment).at(-1)?.rev
}

// A file whose status has not changed since the run started is the version that ran;
// anything changed since, or while it was hashed, is uncertain. Files resolving outside
// the workspace are left to the store, which rejects them before reading.
export async function runManifest(root, file, clock) {
  const resolved = await observedFile(root, file)
  if (!resolved) return undefined
  const before = await stat(resolved.absolute).catch(() => undefined)
  if (!before?.isFile()) return undefined
  const sha256 = await digest(resolved.absolute)
  if (sha256 === null) return { path: resolved.relative, sha256: null, provenance: "too-large" }
  const after = await stat(resolved.absolute).catch(() => undefined)
  const unchanged = after && ["ino", "size", "mtimeMs", "ctimeMs"].every((key) => after[key] === before[key])
  // Equal clock ticks do not establish whether the edit preceded the command.
  return { path: resolved.relative, sha256, provenance: unchanged && clock?.dev === before.dev && before.ctimeMs < clock.at ? "run-bracketed" : "uncertain" }
}

function remember(map, key, value) {
  map.delete(key)
  map.set(key, value)
  if (map.size > 200) map.delete(map.keys().next().value)
}

async function observedFile(workspace, filePath) {
  const root = await realpath(workspace)
  const absolute = await realpath(path.resolve(root, filePath)).catch(() => undefined)
  if (!absolute) return undefined
  const relative = path.relative(root, absolute)
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || relative === ".nurel" || relative.startsWith(`.nurel${path.sep}`)) return undefined
  return { absolute, relative: relative.split(path.sep).join("/") }
}

async function digest(file) {
  const info = await stat(file).catch(() => undefined)
  if (!info?.isFile() || info.size > OBSERVED_BYTES) return null
  return createHash("sha256").update(await readFile(file)).digest("hex")
}

// Bind only standalone, observed harness commands. Never infer coverage from
// shell fragments or a command that merely printed a replay's name.
async function acceptanceInputs(root, command) {
  if (command === "nurelcode testing play") return ["test/journey.json"]
  const match = /^nurelcode godot (test|replay)(?: ([\w./-]+))?$/.exec(command)
  if (!match) return []
  const { planGodot } = await import("./plugins/godot/run.js")
  const { replayPlans } = await import("./plugins/godot/replays.js")
  const { project } = await planGodot(root, { action: "test", path: match[2] })
  const cases = await replayPlans(project)
  if (!cases.length && match[1] === "replay") throw new Error("Replay evidence requires test/replays.json. Restore the predictions and rerun.")
  const files = new Set()
  if (cases.length) files.add("test/replays.json")
  if (await stat(path.join(project, "test/journey.json")).catch((error) => {
    if (error.code !== "ENOENT") throw error
  })) files.add("test/journey.json")
  for (const item of cases) for (const phase of item.phases) {
    const video = phase.expect.render?.video
    if (video) files.add(video.file)
  }
  return [...files].map((file) => relative(root, path.join(project, file)))
}

function relative(root, file) {
  return path.relative(root, path.resolve(root, file)).split(path.sep).join("/")
}
