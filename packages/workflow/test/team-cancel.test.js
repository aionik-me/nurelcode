import { test } from "node:test"
import assert from "node:assert/strict"
import { RECOVERY_ATTEMPTS, recoveryStep, submittedCancelRefusal } from "../src/team-reminders.js"

test("main cannot cancel submitted work without saying what is wrong with it", () => {
  const task = (state) => ({ id: "task-1", agent: "coder-a", title: "Fix the status line", state })
  for (const state of ["waiting-review", "reviewing", "approved", "testing", "ready"]) {
    assert.match(submittedCancelRefusal(task(state), undefined), /^Not cancelled: coder-a task task-1 .* no reason to cancel or replace it/)
    assert.match(submittedCancelRefusal(task(state), "restart"), /at least 20 characters/, "a word is not a reason")
    assert.equal(submittedCancelRefusal(task(state), "The fix edits the wrong status file; superseded by task-2"), undefined)
  }
  for (const state of ["queued", "running", "fixing", "tests-failed", "rejected"]) assert.equal(submittedCancelRefusal(task(state), undefined), undefined)
})

test("a stopped review run is brought back once per new stop, five stops at most, then the coordinator hears why", () => {
  const tried = new Map()
  assert.equal(recoveryStep(tried, "review-a", "token-1:1"), "attempt")
  assert.equal(recoveryStep(tried, "review-a", "token-1:1"), "done", "the same stop is not tried twice")
  assert.deepEqual(["token-2:2", "token-3:3", "token-4:4", "token-5:5"].map((run) => recoveryStep(tried, "review-a", run)), ["attempt", "attempt", "attempt", "attempt"])
  assert.equal(recoveryStep(tried, "review-a", "token-6:6"), "exhausted")
  assert.equal(recoveryStep(tried, "review-b", "token-1:1"), "attempt", "each review counts its own stops")
  assert.equal(RECOVERY_ATTEMPTS, 5)
  assert.equal(recoveryStep(tried, "review-c", "token-1:1", { status: "invalidated" }), "unreplayable", "a run refused the same way every time is not tried again")
  assert.equal(recoveryStep(tried, "review-d", "token-1:1"), "attempt", "an error's wording decides nothing")
})
