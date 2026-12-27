import { attachSession, detachSession } from "../team-attach.js"

// One UI's durable attachment: route lookups and writes may finish after another route, draft or
// disposal arrives. Serialize writes, recheck the route after lookups, and acknowledge only a
// successful write so the fallback poll can retry failures. A missing team store needs only the
// heartbeat, not a new filesystem check on every poll. Disposal removes the last write.
export function attachmentPublisher({ current, main, store, draft, shown }) {
  const state = { pass: undefined, again: false, closed: false, draft: false, retry: false, store: undefined, writing: undefined, closing: undefined }
  const refresh = () => {
    if (state.closed) return Promise.resolve()
    state.again = true
    if (state.pass) return state.pass
    state.pass = (async () => {
      while (state.again && !state.closed) {
        state.again = false
        const sessionID = current()
        const parent = sessionID ? await main(sessionID) : null
        if (state.closed) return
        if (current() !== sessionID) { state.again = true; continue }
        if (parent === undefined) continue
        shown(parent === sessionID ? parent : undefined)
        const records = await store()
        if (state.closed) return
        if (current() !== sessionID) { state.again = true; continue }
        if (!records) { state.draft = draft(); state.retry = false; continue }
        state.store = records
        const drafting = draft()
        state.writing = parent ? attachSession(records, parent, drafting) : detachSession(records)
        await state.writing
        state.writing = undefined
        state.draft = drafting
        state.retry = false
        state.again = current() !== sessionID || draft() !== drafting
      }
    })().catch(() => { state.again = false; state.retry = true }).finally(() => {
      state.pass = undefined
      // An input change can arrive between the loop finishing and this continuation.
      if (state.again && !state.closed) return refresh()
    })
    return state.pass
  }
  return {
    refresh,
    changed: () => state.retry || draft() !== state.draft ? refresh() : Promise.resolve(),
    dispose() {
      state.closed = true
      state.again = false
      // Read-only lookups may never answer. Their closed guards prevent later publication;
      // only a write already started must finish before removing this UI's attachment.
      state.closing ??= Promise.allSettled([state.writing]).then(async () => {
        if (state.store) await detachSession(state.store)
      }).catch(() => {})
      return state.closing
    },
  }
}
