// The finish level (design/finish-level.md): how far the team takes a goal, chosen by the user. It belongs
// to the goal and its criteria, never to an agent: goal.finish is frozen when the goal is set (the
// project's testing.json finish, else solid), and a criterion's own finish wins over it. Only the user
// chooses one: main records the level they named, citing their words (workflow_goal_plan level), or
// they set it themselves (Set finish level, /goal); each change applies at once with undo. Every level is
// finite: a met criterion is closed at all of them, a level never changes acceptance evidence, and more
// work needs the user's next request as a criterion added or revised at that level. A task freezes its
// criterion's level into its goal link when admitted (src/goal-focus.js goalLink): its review and asset
// phase keep that level; a later change reaches only later admissions and follow-ups. Effort stays per
// agent. FINISH is the one table; each existing decision point reads its own row: src/review-angles.js
// the review row (angles, review), src/team-submission.js the follow-up row (followUps), src/assets.js
// the phase ceiling (phase) and src/goal-focus.js the progress breaker (pauseAfter). A library, not a plugin.

export const FINISH_LEVELS = ["ship", "solid", "polish"]
export const DEFAULT_FINISH = "solid"

export const FINISH = {
  ship: {
    label: "Ship", about: "every criterion and no regression; style and unrelated issues optional",
    // Reviews: no angle checklists; a failing criterion, a regression of existing behaviour or a failing
    // required check blocks, and nothing else does.
    angles: "off", review: "Finish level ship: reject for a failing acceptance criterion, a regression of existing behaviour (even one no criterion names) or a failing required check; style, detail and unrelated issues that regress nothing are not blocking.",
    // A merged task's gaps follow up only as a criterion's obligations, never side work's.
    followUps: "criterion",
    phase: "base",
    // Ended tasks in a row that may move no criterion before new tasks pause for the user's direction
    // (src/goal-focus.js, a merged one counting a third): the attempt and one retry. Ship takes the first thing that works and follows
    // up no side gaps, so a second attempt that moves nothing is already a question of direction.
    pauseAfter: 2,
  },
  solid: {
    label: "Solid", about: "plus robustness and tests for the bugs fixed",
    // The project's own review angles (team.reviewAngles) and the reviewer's usual bar.
    angles: undefined, review: undefined,
    followUps: "goal",
    phase: "base",
    // Plus the one follow-up round solid gives a task's gaps before its criterion is checked again.
    pauseAfter: 3,
  },
  polish: {
    label: "Polish", about: "plus the agreed style and detail at the intended view",
    angles: "strict", review: "Finish level polish: also reject when the style and detail its criterion asks for do not hold at the intended view.",
    followUps: "goal",
    phase: "detail",
    // Plus the detail round at the intended view that polish reviews reject for, which no check shows
    // moving until it holds.
    pauseAfter: 4,
  },
}

/** A criterion's level: its own, else its goal's, else the default (a goal set before levels existed). */
export function finishOf(goal, criterion) {
  return criterion?.finish ?? goal?.finish ?? DEFAULT_FINISH
}

/**
 * The levels to name: the goal's, and each active criterion whose level differs from it, as
 * { goal, criteria: [[id, level]] }. criteria are the ledger's, or goal focus's with their own level.
 */
export function finishLevels(goal, criteria) {
  const level = finishOf(goal)
  return { goal: level, criteria: criteria.filter((item) => !item.dropped && item.state !== "dropped" && (item.finish ?? level) !== level).map((item) => [item.id, item.finish]) }
}

/** How the UI names them: "Finish: Solid · C4 Polish". */
export function finishLabel(goal, criteria) {
  const levels = finishLevels(goal, criteria)
  return [`Finish: ${FINISH[levels.goal].label}`, ...levels.criteria.map(([id, level]) => `${id} ${FINISH[level].label}`)].join(" · ")
}

/** How main reads them, only when a level is not the default: "finish polish; C4 ship", else "". */
export function finishNote(goal, criteria) {
  const levels = finishLevels(goal, criteria)
  return [...levels.goal === DEFAULT_FINISH ? [] : [`finish ${levels.goal}`], ...levels.criteria.map(([id, level]) => `${id} ${level}`)].join("; ")
}
