import { test } from "node:test"
import assert from "node:assert/strict"
import { afterKey, sequenceMatcher, viewKey } from "../src/ui/key-bindings.js"

test("a view's actions run after their key, and a key read with one that opened a dialog does nothing", () => {
  const queued = []
  const state = { dialogs: 0, ran: [] }
  const later = afterKey(() => state.dialogs === 0, (fn) => queued.push(fn))
  // "ee" in one read: two edits asked for before either runs.
  later(() => { state.ran.push("edit"); state.dialogs++ })
  later(() => { state.ran.push("edit"); state.dialogs++ })
  assert.deepEqual(state.ran, [], "nothing runs while the key is handled")
  queued.splice(0).forEach((fn) => fn())
  assert.deepEqual([state.ran, state.dialogs], [["edit"], 1], "one dialog, not two stacked")
  state.dialogs = 0
  later(() => state.ran.push("theme"))
  queued.splice(0).forEach((fn) => fn())
  assert.deepEqual(state.ran, ["edit", "theme"], "once it closed, keys act again")
})

const stroke = (key) => (event) => event === key

test("a command sequence claims its prefix and completion, and cancels an interrupted sequence", () => {
  const key = sequenceMatcher([[stroke("leader"), stroke("files")]])
  assert.equal(key("text"), undefined)
  assert.equal(key.pending(), false)
  assert.equal(key("leader"), "prefix")
  assert.equal(key.pending(), true)
  assert.equal(key("files"), "match")
  assert.equal(key.pending(), false)
  assert.equal(key("leader"), "prefix")
  assert.equal(key("other"), "cancel")
  assert.equal(key("files"), undefined, "the canceled prefix cannot capture a later key")
})

test("focus reset removes a partial binding, and checking local-key reservations never advances it", () => {
  const key = sequenceMatcher([[stroke("ctrl-k"), stroke("e")]])
  assert.equal(key.starts("ctrl-k"), true)
  assert.equal(key.starts("e"), false)
  assert.equal(key.pending(), false)
  assert.equal(key("e"), undefined)
  assert.equal(key("ctrl-k"), "prefix")
  key.reset()
  assert.equal(key.pending(), false)
  assert.equal(key("e"), undefined)
})

test("a fresh prefix restarts a sequence, alternatives share a prefix, and completion clears every path", () => {
  const key = sequenceMatcher([[stroke("leader"), stroke("files")], [stroke("leader"), stroke("btw")]])
  assert.equal(key("leader"), "prefix")
  assert.equal(key("leader"), "prefix")
  assert.equal(key("btw"), "match")
  assert.equal(key("files"), undefined, "another path cannot retain the completed command's prefix")
  assert.equal(key("leader"), "prefix")
  assert.equal(key("files"), "match")
})

test("direct chords, longer sequences and unbound commands retain their distinct behavior", () => {
  const direct = sequenceMatcher([[stroke("ctrl-e")]])
  assert.equal(direct("ctrl-e"), "match")
  assert.equal(direct("ctrl-e"), "match")
  const long = sequenceMatcher([[stroke("ctrl-k"), stroke("e"), stroke("f")]])
  assert.equal(long("ctrl-k"), "prefix")
  assert.equal(long("e"), "prefix")
  assert.equal(long("f"), "match")
  const none = sequenceMatcher([])
  assert.equal(none.starts("ctrl-e"), false)
  assert.equal(none("ctrl-e"), undefined)
  assert.equal(none.pending(), false)
})

test("a full-screen view's letter is the key alone: never with Ctrl, Alt or Cmd, nor the leader or the key that ends its chord", () => {
  const press = (name, mods = {}) => ({ name, sequence: name, ctrl: false, meta: false, super: false, shift: false, ...mods })
  const leader = (event) => event.ctrl && event.name === "x"
  const held = { armed: false }
  assert.equal(viewKey(press("d"), held, leader), "d")
  assert.equal(viewKey(press("d", { ctrl: true }), held, leader), undefined, "Ctrl+D is not d: it never disables an agent")
  assert.equal(viewKey(press("r", { meta: true }), held, leader), undefined, "Alt+R")
  assert.equal(viewKey(press("e", { super: true }), held, leader), undefined, "Cmd+E")
  assert.equal(viewKey(press("e", { option: true }), held, leader), undefined, "Option+E")
  assert.equal(viewKey(press("x", { ctrl: true }), held, leader), undefined, "the leader (named x) never clears the filters")
  assert.equal(viewKey(press("a"), held, leader), undefined, "the key after the leader ends its chord, not a view action")
  assert.equal(viewKey(press("a"), held, leader), "a", "and the next one is the view's again")
  assert.equal(viewKey(press("tab", { shift: true }), held, leader), "tab", "Shift keeps its key")
  assert.equal(viewKey(press("?", { shift: true, name: "/" , sequence: "?" }), held, leader), "?")
})
