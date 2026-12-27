import { test } from "node:test"
import assert from "node:assert/strict"
import { terminalKeys } from "../src/ui/terminal-input.js"
import { chordHint, sequenceMatcher } from "../src/ui/key-bindings.js"

const event = (name, ctrl = false) => ({ name, ctrl })
const key = (name, ctrl = false) => (input) => input.name === name && Boolean(input.ctrl) === ctrl
const configured = (path) => terminalKeys({ leader: key("x", true),
  toggle: sequenceMatcher(path.length ? [path] : []) })

test("the terminal leaves on its direct toggle and forwards other shell keys", () => {
  const input = configured([key("j", true)])
  assert.equal(input(event("j", true)).type, "leave")
  assert.equal(input(event("j")).type, "key")
  assert.equal(input(event("v", true)).type, "key", "the shell keeps its own paste chord")
})

test("the terminal claims a configured sequence, consumes cancellation and resets on blur", () => {
  const input = configured([key("k", true), key("r")])
  assert.equal(input(event("k", true)).type, "prefix")
  assert.equal(input(event("r")).type, "leave")
  assert.equal(input(event("k", true)).type, "prefix")
  assert.equal(input(event("e")).type, "prefix", "an interrupted reserved sequence does not write to the shell")
  assert.equal(input(event("r")).type, "key")
  input(event("k", true))
  input.reset()
  assert.equal(input(event("r")).type, "key", "a dialog or focus change clears the partial toggle")
})

test("the default toggle and other local leader actions remain distinct", () => {
  const input = configured([key("x", true), key("j")])
  assert.equal(input(event("x", true)).type, "prefix")
  assert.equal(input(event("j")).type, "leave")
  input(event("x", true))
  assert.equal(input(event("v")).type, "leader", "split stays a terminal action")
  const held = event("x", true)
  input(held)
  assert.deepEqual(input(event("x", true)), { type: "send-leader", event: held })
  assert.equal(input(event("j")).type, "key")
})

test("an unbound terminal toggle does not invent the default leader-j command", () => {
  const input = configured([])
  input(event("x", true))
  assert.equal(input(event("j")).type, "leader")
})

test("a longer toggle sharing the leader keeps unrelated local actions", () => {
  const input = configured([key("x", true), key("j"), key("r")])
  input(event("x", true))
  assert.equal(input(event("w")).type, "leader")
  input(event("x", true))
  assert.equal(input(event("j")).type, "prefix")
  assert.equal(input(event("r")).type, "leave")
})

test("terminal action hints omit chords reserved by the toggle without advancing its sequence", () => {
  const binding = { label: "^x", event: event("x", true) }
  const toggle = sequenceMatcher([[key("x", true), key("s")]])
  assert.equal(chordHint(binding, toggle, "s"), "")
  assert.equal(chordHint(binding, toggle, "w"), "^x w")
  assert.equal(toggle.pending(), false)
  toggle(binding.event)
  assert.equal(chordHint(binding, toggle, "w"), "^x w")
  assert.equal(toggle.pending(), true, "drawing hints leaves an active prefix intact")
  assert.equal(toggle(event("s")), "match")
  const arrows = sequenceMatcher([[key("x", true), key("left")]])
  assert.equal(chordHint(binding, arrows, "←→↓"), "^x →↓")
  assert.equal(chordHint(binding, sequenceMatcher([[key("x", true)]]), "w"), "")
  assert.equal(chordHint(undefined, toggle, "w"), "")
  const alternate = sequenceMatcher([[key("x", true), key("x")]])
  assert.equal(chordHint(binding, alternate, "x"), "")
  assert.equal(chordHint(binding, alternate, "<leader>"), "^x ^x")
  assert.equal(chordHint(binding, sequenceMatcher([[key("x", true), key("x", true)]]), "<leader>"), "")
})

test("dock hints omit local actions intercepted by direct toggles or longer prefixes", () => {
  const binding = { label: "^x", event: event("x", true) }
  const direct = sequenceMatcher([[key("left")]])
  const input = terminalKeys({ leader: key("x", true), toggle: direct })
  input(binding.event)
  assert.equal(input(event("left")).type, "leave")
  assert.equal(chordHint(binding, direct, "←→↓"), "^x →↓")
  const toggle = sequenceMatcher([[key("x", true), key("n"), key("r")]])
  const longer = terminalKeys({ leader: key("x", true), toggle })
  longer(binding.event)
  assert.equal(longer(event("n")).type, "prefix")
  assert.equal(chordHint(binding, toggle, "n"), "")
  assert.equal(chordHint(binding, toggle, "w"), "^x w")
  assert.equal(toggle.pending(), true)
  assert.equal(longer(event("r")).type, "leave")
})

test("the leader then Esc gives the keys back; Esc alone, and Esc inside a longer toggle, stay the shell's or the toggle's", () => {
  const input = configured([key("x", true), key("j")])
  input(event("x", true))
  assert.equal(input(event("escape")).type, "leave")
  assert.equal(input(event("escape")).type, "key", "Esc alone goes to the shell (vim, readline)")
  input(event("x", true))
  assert.equal(input(event("escape", true)).type, "leader", "Ctrl+Esc after the leader is not the way back")
  const longer = configured([key("x", true), key("escape"), key("j")])
  longer(event("x", true))
  assert.equal(longer(event("escape")).type, "prefix", "a toggle that goes on after Esc keeps its sequence")
  assert.equal(longer(event("j")).type, "leave")
})
