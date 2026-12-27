import { access } from "node:fs/promises"
import path from "node:path"
import { assessGoal, emptyLedger, goalSummary, lessonProposals, loadGoal, settingProposals } from "../goal.js"
import { carriedLessons, loadLessons } from "../lessons.js"

// Poll one goal summary at a time. A confirmed user change invalidates an older read and queues
// one fresh read; ordinary polls just join it. Disposing never waits for a read-only lookup.
// direction is the progress breaker's label while it holds (src/goal-focus.js), read from the team
// store where one exists, without creating it: the poll sees evidence that resumes the team at once.
// A workspace without a goal ledger, as most are, costs the poll one stat: the ledger's own lookup
// makes and checks .nurel twice a read.
export function goalStateReader({ workspace, onSummary, onReview, active = () => true,
  read = () => access(path.join(workspace, ".nurel", "goal.json"))
    .then(() => loadGoal(workspace).then((ledger) => assessGoal(workspace, ledger)), () => emptyLedger()),
  direction = async () => {
    const { teamStore } = await import("../team-store.js")
    const { directionLabel, goalFocus } = await import("../goal-focus.js")
    const store = await teamStore(workspace, { initialize: false }).catch(() => undefined)
    return store && directionLabel(await goalFocus(store))
  } }) {
  const state = { pass: undefined, again: false, closed: false, last: "" }
  const refresh = () => {
    if (!workspace || state.closed || !active()) return Promise.resolve()
    if (state.pass) return state.pass
    state.again = true
    state.pass = Promise.resolve().then(async () => {
      while (state.again && !state.closed && active()) {
        state.again = false
        const result = await read().then(async (assessed) => {
          // Hand-added lessons are in no prompt until the user accepts them (src/lessons.js); what carried
          // over when acceptance first applied is said here until /lessons or nurelcode lessons tells it.
          const waiting = (await loadLessons(workspace).catch(() => [])).filter((item) => item.unaccepted).length
          const carried = await carriedLessons(workspace).catch(() => undefined)
          const counts = [[lessonProposals(assessed).length, "lesson"], [settingProposals(assessed).length, "team setting"], [waiting, "hand-added lesson"]].filter(([count]) => count)
          const summary = goalSummary(assessed)
          // Only a goal still being worked on can be paused for direction.
          const paused = summary.goal && !summary.done ? await direction().catch(() => undefined) : undefined
          return { summary: { ...summary, ...paused ? { direction: paused } : {} },
            review: carried ? `Lessons now need your acceptance: ${carried.accepted} carried over${carried.waiting ? `, ${carried.waiting} hand-added to review` : ""} · /lessons`
              : counts.length ? `${counts.map(([count, noun]) => `${count} ${noun}${count === 1 ? "" : "s"}`).join(", ")}${counts.length > 1 ? "" : " to review"} · /lessons` : "" }
        }, (error) => ({ summary: { error: error.message }, review: "" }))
        if (state.closed || !active()) return
        if (state.again) continue
        onReview(result.review)
        const text = JSON.stringify(result.summary)
        if (text !== state.last) { state.last = text; onSummary(result.summary) }
      }
    }).finally(() => {
      state.pass = undefined
      // A change may arrive after the loop ends but before its promise settles.
      if (state.again && !state.closed && active()) return refresh()
    })
    return state.pass
  }
  return {
    refresh,
    changed() {
      if (state.closed || !active()) return Promise.resolve()
      state.again = true
      return refresh()
    },
    dispose() { state.closed = true; state.again = false },
  }
}
