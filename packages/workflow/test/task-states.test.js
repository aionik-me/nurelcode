import { test } from "node:test"
import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { ENDED, STOPS, TASK_TRANSITIONS } from "../src/task-states.js"

const source = fileURLToPath(new URL("../src/", import.meta.url))

// The bridge told a peer a task's "result" and forgot the link when its test gate failed once; the
// task went back to its repair and was merged later, and the peer never heard.
test("the ended states are exactly those a task never leaves; a failed test gate is not one", () => {
  assert.deepEqual([...ENDED].sort(), ["cancelled", "failed", "merged", "rejected", "timed-out"])
  assert.equal(ENDED.has("tests-failed"), false)
  assert.ok(TASK_TRANSITIONS["tests-failed"].length > 0)
  for (const [state, next] of Object.entries(TASK_TRANSITIONS)) assert.equal(ENDED.has(state), next.length === 0, state)
})

// A conflict state the table allowed and the views handled was never written: conflicts go
// integrating -> fixing. Every state the table holds is one some team module writes, reachable from
// queued, and every state a task does not end in leads to one it ends in.
test("every task state has a writer, is reachable from queued, and leads to an end", async () => {
  const names = (await readdir(source)).filter((name) => /^team-.*\.js$/.test(name) && !["team-panel.js", "team-view.js"].includes(name))
  const text = (await Promise.all(names.map((name) => readFile(`${source}${name}`, "utf8")))).join("\n")
  // Written by versions before review failures went back to waiting-review; saved stores may hold it.
  const legacy = ["failed"]
  const unwritten = Object.keys(TASK_TRANSITIONS).filter((state) => !new RegExp(`(?:state: |transition\\([^,()]+, )(?:[^,;()]*[?:] )?"${state}"`).test(text))
  assert.deepEqual(unwritten, legacy, "a state nothing writes is dead: remove it from the table and the views")
  const reach = (from, seen = new Set([from])) => {
    [...TASK_TRANSITIONS[from], ...ENDED.has(from) ? [] : STOPS].filter((next) => !seen.has(next)).forEach((next) => { seen.add(next); reach(next, seen) })
    return seen
  }
  const reachable = reach("queued")
  assert.deepEqual(Object.keys(TASK_TRANSITIONS).filter((state) => !reachable.has(state) && !legacy.includes(state)), [], "every state is reachable from queued")
  for (const state of Object.keys(TASK_TRANSITIONS).filter((item) => !ENDED.has(item)))
    assert.ok([...reach(state)].some((next) => ENDED.has(next)), `${state} leads to an ended state`)
})
