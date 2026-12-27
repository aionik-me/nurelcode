import { test } from "node:test"
import assert from "node:assert/strict"
import { setTimeout as delay } from "node:timers/promises"
import { team } from "./fixtures/team-mail.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { teamEventPlugin } from "./fixtures/session-events.js"
import { attachSession, attachedSessions } from "../src/team-attach.js"
import { buildConfig } from "../src/config.js"

// The root's sweep with no task left to work on: a pass runs only once something it depends on
// changed. Time passing is such a dependency (a refused wake is due again a minute later), and so is
// who is attached (a UI that lapsed and came back), though neither changes a team record.

// The root of a team whose only task failed, its main session idle, with a client whose prompts
// answer `answer`: each prompt's time since `start`, and each pass the root ran.
async function failedTeam(t, { answer, status = {} }) {
  const setup = await team(t)
  const current = await setup.store.task(setup.task.id)
  await setup.store.transition(current.id, { revision: current.revision, state: "failed", phase: "ended", lastError: "The coder's server refused every request" })
  await attachSession(setup.store, setup.coordinator.sessionID)
  const start = Date.now()
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: start })
  const state = { prompts: [], passes: [], looks: 0, status }
  const client = { session: { status: async () => { state.looks += 1; return { data: state.status } }, prompt: async () => ({ data: {} }), promptAsync: async (request) => {
    state.prompts.push({ session: request.path.id, at: Date.now() - start })
    return answer
  } } }
  const options = buildConfig(teamRegistry(), "/tmp/registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const hooks = await teamEventPlugin({ directory: setup.workspace, client, onReconcile: (pass) => state.passes.push(pass) }, options)
  t.after(() => hooks.dispose?.())
  return { setup, state, hooks }
}

// Ten seconds of the sweep: the passes its tick started, once they finished. The tick looks at the
// session statuses first; a pass it starts follows within moments of its record listing, and one it
// skips shows nothing, so each is given time to show.
async function tick(t, state, { heartbeat } = {}) {
  if (heartbeat) await attachSession(heartbeat.store, heartbeat.sessionID)
  const before = { passes: state.passes.length, looks: state.looks }
  t.mock.timers.tick(10000)
  for (let waited = 0; waited < 2000 && state.looks === before.looks; waited += 10) await delay(10)
  for (let waited = 0; waited < 1000 && state.passes.length === before.passes; waited += 10) await delay(10)
  await Promise.allSettled(state.passes)
  return state.passes.length - before.passes
}

// One heartbeat of the main session's UI, with no clock tick: the passes it started, once they
// finished. The attached folder's watcher looks every half second, so a heartbeat that starts no
// pass is given time to show one.
async function heartbeat(failed) {
  const before = failed.state.passes.length
  await attachSession(failed.setup.store, failed.setup.coordinator.sessionID)
  await delay(1500)
  await Promise.allSettled(failed.state.passes)
  return failed.state.passes.length - before
}

test("a refused wake is tried again when due though no record or status changed, and the quiet ticks between run no pass", { timeout: 30000 }, async (t) => {
  const failed = await failedTeam(t, { answer: { error: { message: "The session refused the prompt" } } })
  const heartbeat = { store: failed.setup.store, sessionID: failed.setup.coordinator.sessionID }
  await failed.hooks.event({ event: { type: "session.idle", properties: { sessionID: heartbeat.sessionID } } })
  assert.deepEqual(failed.state.prompts.map((prompt) => prompt.at), [0], "the first wake was refused")
  const passes = []
  for (let index = 0; index < 15; index++) passes.push(await tick(t, failed.state, { heartbeat }))
  assert.deepEqual(failed.state.prompts.map((prompt) => [prompt.session, prompt.at]), [0, 60000, 120000].map((at) => [heartbeat.sessionID, at]),
    "a minute apart, three tries in all, with nothing but time changed")
  // Each try is due (60 s, 120 s), and each refusal it records is a change the next tick passes for;
  // every other tick finds nothing changed or due and runs no pass, after the last try too.
  assert.deepEqual(passes, [1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0])
})

test("a main session whose only UI lapsed and came back gets the wake that waited for it", { timeout: 30000 }, async (t) => {
  // Busy at first: the failure's urgent notice is sent, and no wake.
  const failed = await failedTeam(t, { answer: {}, status: { ses_coord: { type: "busy" } } })
  const passes = []
  for (let index = 0; index < 5; index++) passes.push(await tick(t, failed.state))
  // Idle 60 s after its UI's last heartbeat, so no longer attached: its wake waits for it.
  failed.state.status = {}
  passes.push(await tick(t, failed.state))
  passes.push(await tick(t, failed.state))
  assert.deepEqual(failed.state.prompts, [], "nothing wakes a main session nobody shows")
  assert.equal(passes.at(-1), 0, "nothing changed since")
  // Its UI heartbeats again, as after a computer slept: the same session, only shown anew.
  await attachSession(failed.setup.store, failed.setup.coordinator.sessionID)
  for (let waited = 0; waited < 3000 && !failed.state.prompts.length; waited += 50) await delay(50)
  await Promise.allSettled(failed.state.passes)
  assert.deepEqual(failed.state.prompts.map((prompt) => prompt.session), [failed.setup.coordinator.sessionID], "the waiting wake reached it")
})

test("a main session whose clock went back gets one pass from its UI's next heartbeat, and none from the one after", { timeout: 30000 }, async (t) => {
  const failed = await failedTeam(t, { answer: {} })
  const sessionID = failed.setup.coordinator.sessionID
  await failed.hooks.event({ event: { type: "session.idle", properties: { sessionID } } })
  await Promise.allSettled(failed.state.passes)
  // A minute back, longer than an attachment lives: the record its UI wrote reads as from the
  // future, so no longer fresh, and the session as unattached until the UI heartbeats again.
  t.mock.timers.setTime(Date.now() - 60000)
  assert.deepEqual(await attachedSessions(failed.setup.store), new Set(), "the earlier heartbeat lapsed with the jump")
  // The same session, shown anew, as after a computer slept; the heartbeat after it finds nothing new.
  assert.deepEqual([await heartbeat(failed), await heartbeat(failed)], [1, 0])
})
