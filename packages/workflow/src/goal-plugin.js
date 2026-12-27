import path from "node:path"
import { pluginTool } from "./plugin-api.js"
import { goalTools } from "./goal-tools.js"
import { lessonsFindTool, runLessonsFind } from "./lessons.js"
import { PROJECT_SETTINGS } from "./setting-proposals.js"
import { FINISH_LEVELS } from "./finish.js"
import { hooks, INSPECTION_TOOLS, PLAN_TOOL, SHELL_TOOL } from "./engine/index.js"
import { loadGoal, researchActive } from "./goal.js"
import { startupTimed } from "./startup.js"
import { projectMap } from "./project-map.js"
import { registerAdmissionHook } from "./team-admission-hooks.js"

export default startupTimed("goal-plugin", goalPlugin)

// The investigators have their own task tool gate. Main still needs the
// ledger, coordination and read tools in the session that owns Research.
const RESEARCH_TOOLS = new Set([...INSPECTION_TOOLS, PLAN_TOOL, "workflow_goal_plan", "workflow_goal_record", "workflow_goal_status",
  "workflow_inbox", "workflow_agents_status", "workflow_task_status", "workflow_team_stats", "workflow_team_guide", "workflow_team_wait",
  "workflow_task_start", "workflow_task_cancel", "workflow_message", "workflow_lessons", "workflow_image_view", "workflow_image_find",
  "workflow_image_check", "workflow_plan_status", "workflow_plan_set", "workflow_plan_revise", "workflow_plan_complete"])

// Absence needs an observed status. Accept only literal relative paths
// with no expansions, redirections, command substitutions or parent traversal.
function absenceCheck(command) {
  return typeof command === "string" && command.split(/\s*&&\s*/).every((part) =>
    /^test +! +-e +(?:[a-z0-9_-][a-z0-9._-]*\/)*[a-z0-9_-][a-z0-9._-]*$/i.test(part.trim()))
}

async function goalPlugin(input, options) {
  const tool = await pluginTool(input)
  const goal = goalTools(input, options)
  const z = tool.schema
  goal.tools.workflow_goal_status.args = { detail: z.boolean().describe("Also each criterion's evidence sources, the full proposals and the last three checkpoints").optional() }
  // Each limit is in the schema as well as checked: a request refused for length costs a whole model
  // request at a large context. The runtime does not enforce the schema, so a tool may still trim.
  goal.tools.workflow_goal_plan.args = {
    action: z.enum(["goal", "add", "revise", "drop", "level", "finish", "abandon"]), reason: z.string().max(500),
    statement: z.string().max(1000).describe("The goal, at most 1000 characters (goal)").optional(),
    criteria: z.array(z.string().max(400)).min(1).max(12).describe("1-12 acceptance criteria, each at most 400 characters (goal)").optional(),
    constraints: z.array(z.string().max(300)).max(10).describe("Only limits from the user or verified requirements. Never turn a chosen approach or existing assets into a restriction.").optional(),
    non_goals: z.array(z.string().max(300)).max(10).describe("Only limits from the user or verified requirements. Never turn a chosen approach or existing assets into a restriction.").optional(),
    criterion: z.string().describe("A criterion's id such as C3 (revise, drop, level)").optional(),
    text: z.string().max(400).describe("Criterion wording, at most 400 characters (add, revise)").optional(),
    priority: z.enum(["main", "secondary"]).describe("Priority (add, revise): main, the default, or secondary").optional(),
    level: z.enum(FINISH_LEVELS).describe("The user's chosen finish level; reason quotes them").optional(),
  }
  goal.tools.workflow_lesson_propose.args = {
    text: z.string().max(400).describe("The lesson, one line of at most 400 characters"), why: z.string().describe("What happened that teaches it"),
    roles: z.array(z.enum(["main", "coder", "reviewer"])).describe("Who follows it; leave out for all").optional(),
    tags: z.array(z.string()).max(6).describe("Up to 6 short words for the work it is about, such as web, tests or blender").optional(),
    replaces: z.array(z.string()).describe("Ids of lessons this one consolidates, such as L2").optional(),
  }
  goal.tools.workflow_team_propose.args = {
    setting: z.enum(PROJECT_SETTINGS), reason: z.string().describe("What failed without this setting"),
    value: z.string().describe("The command (for testing.probe a JavaScript expression, for testing.motion the motion spec's repo path, for testing.challenges a JSON object); none turns it off, default removes it").optional(),
    paths: z.array(z.string()).describe("For testing.artifacts: the allowed paths, replacing the list (**/NAME allows NAME at any depth, such as **/dist); for testing.overlays: CSS selectors; for production.*: its entries").optional(),
  }
  goal.tools.workflow_goal_record.args = {
    type: z.enum(["evidence", "checkpoint"]), summary: z.string().max(2000).describe("At most 2000 characters for evidence, 1000 for a checkpoint"), criterion: z.string().optional(),
    kind: z.enum(["test", "check", "review", "manual"]).optional(), outcome: z.enum(["pass", "fail"]).optional(),
    command: z.string().max(500).optional(), files: z.array(z.string()).max(50).optional(), absent: z.array(z.string()).max(50).optional(), task_id: z.string().optional(),
    replaces: z.array(z.string()).max(10).optional(), replace_reason: z.string().max(500).describe("Why it checks the same").optional(),
    next: z.string().max(500).describe("At most 500 characters").optional(), blockers: z.string().max(500).describe("At most 500 characters").optional(),
  }
  // Team settings are the coding team's (its setup, gate and checks): options.team false (src/config.js)
  // means no coder, so there is none to propose.
  if (options.team === false) delete goal.tools.workflow_team_propose
  // In main's own Instance, main and chat agents search the project's lessons; coders and reviewers
  // have their own workflow_lessons (src/team-tool-hooks.js, src/team-plugin.js).
  const own = path.resolve(input.directory ?? options.workspace) === path.resolve(options.workspace)
  // A coder's assignment carries the project map of its own worktree, as main's prompt carries the
  // project's (src/lessons.js): frozen with that input, so the coder's prompt prefix holds. Each
  // admission's map is taken once: a retry before the input freezes gives the same one.
  if (own && options.team) {
    const mapped = new Map()
    registerAdmissionHook(async (actor, admission) => {
      if (actor.role !== "coder" || admission?.kind !== "task") return
      if (!mapped.has(admission.id)) mapped.set(admission.id, await projectMap(actor.directory).catch(() => ""))
      if (mapped.size > 256) mapped.delete(mapped.keys().next().value)
      return mapped.get(admission.id) || undefined
    }, { workspace: options.workspace, key: "project-map" })
  }
  // Observation and reminders are best effort. Invalid /goal commands carry a
  // frozen explanation and toast; no admission error should break the terminal.
  return hooks({
    tools: own ? { ...goal.tools, workflow_lessons: tool({ ...lessonsFindTool(z), execute: (args) => runLessonsFind(options.workspace, args) }) } : goal.tools,
    admit: async (turn, message) => goal.admit(turn, message).catch(() => {}),
    onAdmissionError: () => {},
    compacting: async (hook) => goal.compacting(hook.sessionID),
    beforeTool: async (call, output) => {
      if (own && call.sessionID && !RESEARCH_TOOLS.has(call.tool)) {
        const current = (await loadGoal(options.workspace)).goal
        if (current?.relentless?.sessionID === call.sessionID && researchActive(current)
          && !(call.tool === SHELL_TOOL && !output.args?.workdir && absenceCheck(output.args?.command)))
          throw new Error("Research is read-only. Use read, grep and glob, then record manual evidence with source paths. Only literal test ! -e path checks from the project root are allowed in the shell. Turn off Research in /relentless before implementation.")
      }
      await goal.before(call, output).catch(() => {})
    },
    afterTool: async (call, output) => goal.after(call, output).catch(() => {}),
    rewriteSystem: async (hook, output) => goal.system(hook, output).catch(() => {}),
  })
}
