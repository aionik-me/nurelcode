import { test } from "node:test"
import assert from "node:assert/strict"
import { CAPABILITIES, EVENTS, hooks, useRuntime, watchSessions } from "../src/engine/index.js"
import { sessionEvents } from "./fixtures/session-events.js"

for (const version of ["1.19.3", "1.19.4"]) {
  test(`team watcher observes its foreign session and closes once on runtime ${version}`, { timeout: 5000 }, async (t) => {
    useRuntime(version)
    const directory = "/private/team-profile/root"
    const foreign = "/private/team-profile/coder"
    const feed = sessionEvents(directory)
    const observed = []
    const state = { disposed: 0 }
    const watcher = watchSessions(feed.client, new Set(["ses_coder"]), value => observed.push(value))
    const lifecycle = hooks({
      directory,
      onEvent: watcher.event,
      onDispose: async () => { await watcher.dispose(); state.disposed++ },
    })
    t.after(async () => {
      try { await lifecycle.dispose() } finally { useRuntime(undefined) }
    })

    assert.equal(CAPABILITIES.eventScope, "directory")
    await feed.emit("server.connected")
    assert.equal(await watcher.ready, true)
    await feed.emit("session.idle", { sessionID: "ses_unrelated" }, foreign)
    await feed.emit("session.idle", { sessionID: "ses_coder" }, foreign)
    assert.deepEqual(observed.filter(value => value.kind === EVENTS.idle).map(value => [value.sessionID, value.directory]), [["ses_coder", foreign]])

    const count = observed.length
    await lifecycle.event({ event: { type: "session.idle", properties: { sessionID: "ses_coder" } } })
    assert.equal(observed.length, count, "the local hook must not duplicate the global observation")
    await lifecycle.event({ event: { type: EVENTS.disposed, properties: { directory: foreign } } })
    assert.equal(feed.active, true, "another Instance's disposal cannot close this root's stream")
    assert.equal(state.disposed, 0)

    const disposed = { event: { type: EVENTS.disposed, properties: { directory } } }
    if (CAPABILITIES.disposeHook) await lifecycle.dispose()
    else await lifecycle.event(disposed)
    assert.equal(feed.active, false)
    assert.equal(state.disposed, 1)
    await lifecycle.dispose()
    await lifecycle.event(disposed)
    assert.equal(state.disposed, 1, "duplicate lifecycle boundaries join the original teardown")
    await feed.emit("session.idle", { sessionID: "ses_coder" }, foreign)
    assert.equal(observed.length, count, "a closed root cannot receive a late foreign event")
  })
}
