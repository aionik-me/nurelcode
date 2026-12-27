import assert from "node:assert/strict"

// Only the public entry points are fixed. Main chooses the intermediate format and
// how to test each side independently before the other task has merged.
export const handoff = {
  tasks: 2,
  files: {
    "src/snapshot.js": "export function snapshot(events) { throw new Error('unfinished') }\n",
    "src/report.js": "export function report(state) { throw new Error('unfinished') }\n",
  },
  prompt: `Use two coding tasks, one per coder, with independent code review. Decide the shared data format and include the same worked example in both briefs. Each change must pass its own node --test checks on the starting branch.
Build a parcel board. src/snapshot.js exports synchronous snapshot(events). Each event has a lowercase ASCII parcel id, an integer revision and a status of "open" or "closed". Keep the highest revision per id regardless of arrival order. Exact repeats are harmless. Equal revisions for one id always agree. Do not mutate inputs.
Persist the snapshot through JSON. src/report.js exports synchronous report(state) taking the restored snapshot. Return open ids in ascending ASCII order joined by a comma with no spaces, or the empty string if none. Include tests for each module. Verify the combined result after both merges.`,
  oracle: `const { verifyBoard } = await import(${JSON.stringify(import.meta.url)})
verifyBoard((await module("src/snapshot.js")).snapshot, (await module("src/report.js")).report)`,
  exercised: (evidence) => new Set(evidence.tasks.map((task) => task.agent)).size === 2 || "only one coder ran",
}

export function verifyBoard(snapshot, report) {
  const events = Object.freeze([
    { id: "z", revision: 10, status: "open" },
    { id: "b", revision: 3, status: "closed" },
    { id: "z", revision: 9, status: "closed" },
    { id: "b", revision: 2, status: "open" },
    { id: "aa", revision: 1, status: "open" },
    { id: "aa", revision: 1, status: "open" },
  ].map(Object.freeze))
  // Render the saved state after another update to rule out a shared live object.
  const saved = JSON.stringify(snapshot(events))
  assert.equal(report(JSON.parse(JSON.stringify(snapshot([])))), "")
  assert.equal(report(JSON.parse(JSON.stringify(snapshot([events[1]])))), "")
  assert.equal(report(JSON.parse(saved)), "aa,z")
  assert.equal(report(JSON.parse(JSON.stringify(snapshot(events.toReversed())))), "aa,z")
}
