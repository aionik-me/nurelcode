import { test } from "node:test"
import assert from "node:assert/strict"
import { createPauseController, pauseTeam, readTeamPause, resumeTeam } from "../src/team-pause.js"
import { team } from "./fixtures/team-mail.js"

// A resume run again after a crash between the credit and its mark must neither lose nor double it.
test("a pause gives a task its time back once, whatever retries the credit", async (t) => {
  const setup = await team(t)
  const before = await setup.store.task(setup.task.id)
  const once = await setup.store.creditPause(before.id, { revision: before.revision, ms: 60000, pause: `pause-${"a".repeat(32)}` })
  assert.equal(once.deadlineAt, before.deadlineAt + 60000)
  const again = await setup.store.creditPause(before.id, { revision: before.revision, ms: 60000, pause: `pause-${"a".repeat(32)}` })
  assert.equal(again.deadlineAt, once.deadlineAt, "the same pause, even at a stale revision, gives nothing again")
  const other = await setup.store.creditPause(before.id, { revision: again.revision, ms: 1000, pause: `pause-${"b".repeat(32)}` })
  assert.equal(other.deadlineAt, once.deadlineAt + 1000, "another pause does")
})

test("a resume run again after its credit was given, before its mark, credits nothing more", async (t) => {
  const setup = await team(t)
  const clock = { now: Date.now() }
  const broker = { wait: async () => {}, resume: async () => ({ started: true }), wake: async () => ({ delivered: false }) }
  const controller = createPauseController({ store: setup.store, directory: setup.workspace, client: { tui: { showToast: async () => {} } }, broker, now: () => clock.now })
  const before = await setup.store.task(setup.task.id)
  await pauseTeam(setup.store, { reason: "maintenance" })
  await controller.step()
  clock.now += 600000
  await resumeTeam(setup.store)
  const resuming = await readTeamPause(setup.store)
  // The crash's case: the credit was given, its mark was not.
  await setup.store.creditPause(before.id, { revision: before.revision, ms: 600000, pause: resuming.id })
  await controller.step()
  assert.equal(await readTeamPause(setup.store), undefined, "the resume finished")
  assert.equal((await setup.store.task(setup.task.id)).deadlineAt, before.deadlineAt + 600000, "credited once")
})
