import { test } from "node:test"
import assert from "node:assert/strict"
import { copiedNote, copyPick, copyPickHint, copyStatus, macHint, macPasteNote, pasteHint, selectionNote } from "../src/ui/copy-model.js"
import { sshTarget } from "../src/ui/services-model.js"

test("the Copy panel says exactly where unconfirmed text went, and how to select it yourself", () => {
  const tmux = copyStatus({ via: "tmux", confirmed: false, tmux: true, passthrough: false }, { TMUX: "/tmp/tmux-1000/default,1,0" })
  assert.match(tmux, /^In tmux's paste buffer: prefix \] pastes it in tmux\. Your own computer's clipboard only gets it if your terminal accepts clipboard writes: Kitty, WezTerm, Ghostty and iTerm2 with clipboard access on do, Terminal\.app does not\. Select/)
  assert.match(tmux, /Select the text below with the mouse to copy it yourself; if tmux's mouse is on, hold Fn in Terminal\.app/)
  assert.doesNotMatch(tmux, /passthrough/)
  assert.match(copyStatus({ via: "tmux", confirmed: false, tmux: true, passthrough: true }, { TMUX: "x" }), /tmux's passthrough sent it there too/)
  const terminal = copyStatus({ via: "terminal", confirmed: false, tmux: false }, {})
  assert.match(terminal, /^Sent to your terminal as a clipboard write \(OSC 52\)\. Your own computer's clipboard only gets it if/)
  assert.match(terminal, /yourself\.$/, "outside tmux no tmux advice")
  assert.match(copyStatus({ via: "terminal", confirmed: false, tmux: "failed" }, { TMUX: "x" }), /^tmux did not take it into its paste buffer, so it was sent to your terminal/)
  assert.equal(copyStatus(undefined, {}), "Select the text below with the mouse to copy it yourself.", "shown only to select: nothing claims a copy")
})

test("a confirmed copy names the tool that took it, and tmux's buffer when it holds the text too", () => {
  assert.equal(copiedNote({ via: "pbcopy", confirmed: true, tmux: false }, "URL", "http://localhost:3000"), "Copied the URL with pbcopy: http://localhost:3000")
  assert.equal(copiedNote({ via: "pbcopy", confirmed: true, tmux: true }, "path", "/a"), "Copied the path with pbcopy (tmux's paste buffer has it too): /a")
  assert.equal(copiedNote({ via: "mac", confirmed: true, tmux: false }, "path", "/a"), "Copied the path to your Mac's clipboard: /a")
})

test("a mouse selection's note claims a copy only where it surely reached a clipboard, and over SSH without a companion names the fix", () => {
  assert.deepEqual(selectionNote({ via: "mac", confirmed: true, tmux: false }), { text: "Copied to your Mac's clipboard.", variant: "success" })
  // A copy that failed (the terminal gone mid-write) says so, rather than nothing at all.
  assert.deepEqual(selectionNote({ via: "none", confirmed: false, error: "write EPIPE" }), { text: "The selection was not copied: write EPIPE", variant: "error" })
  assert.deepEqual(selectionNote({ via: "pbcopy", confirmed: true, tmux: true }), { text: "Copied with pbcopy (tmux's paste buffer has it too).", variant: "success" })
  const target = sshTarget({ SSH_CONNECTION: "10.237.16.5 52144 10.237.29.42 22" }, "system")
  const terminal = selectionNote({ via: "terminal", confirmed: false, tmux: false }, target)
  assert.equal(terminal.variant, "warning")
  assert.match(terminal.text, /^Sent to your terminal as a clipboard write \(OSC 52\)\. Your own computer's clipboard only gets it if your terminal accepts clipboard writes: .*Terminal\.app does not\./)
  assert.match(terminal.text, /hold Fn in Terminal\.app, Option in iTerm2 or Shift elsewhere while dragging\. On your Mac run nurelcode companion install 10\.237\.29\.42 once;/)
  assert.doesNotMatch(terminal.text, /Copied/, "never a copy that may not have happened")
  const tmux = selectionNote({ via: "tmux", confirmed: false, tmux: true, passthrough: true })
  assert.match(tmux.text, /^In tmux's paste buffer: prefix \] pastes it in tmux\. .*tmux's passthrough sent it there too\./)
  assert.doesNotMatch(tmux.text, /companion install/, "with no SSH target, or with a companion connected, no fix to name")
})

test("the chat names the paste key where Cmd+V of a picture does nothing, and over SSH only while the companion reads the Mac", () => {
  const terminal = { TERM_PROGRAM: "Apple_Terminal" }
  const named = (key) => ({ prompt: `${key} pastes images`, shortcut: key, sidebar: undefined })
  assert.deepEqual(pasteHint({ key: "ctrl+v", env: terminal, ssh: false, mac: false }), named("ctrl+v"), "macOS Terminal: the prompt and the home screen")
  assert.deepEqual(pasteHint({ key: "ctrl+shift+v", env: terminal, ssh: false, mac: false }), named("ctrl+shift+v"), "the key as the user rebound it")
  assert.deepEqual(pasteHint({ key: "ctrl+v", env: { TERM_PROGRAM: "iTerm.app" }, ssh: false, mac: false }),
    { prompt: undefined, shortcut: "ctrl+v", sidebar: undefined }, "elsewhere only the home screen's shortcuts")
  assert.deepEqual(pasteHint({ key: "ctrl+v", env: {}, ssh: true, mac: true }), named("ctrl+v"), "over SSH with the companion, in any terminal")
  assert.deepEqual(pasteHint({ key: "ctrl+v", env: terminal, ssh: true, mac: false }),
    { prompt: undefined, shortcut: undefined, sidebar: "nurelcode companion install on Mac" }, "over SSH without it the key reads the wrong clipboard")
  assert.deepEqual(pasteHint({ key: "", env: terminal, ssh: false, mac: false }), { prompt: undefined, shortcut: undefined, sidebar: undefined }, "an unbound key is never named")
})

test("a picture pasted from the Mac says what went wrong in words naming the key the user pressed", () => {
  assert.deepEqual(macPasteNote("empty", { key: "ctrl+shift+v" }), { variant: "warning",
    message: "Your Mac's clipboard holds no picture: ctrl+shift+v pastes pictures from it, your terminal's Cmd+V pastes text" })
  assert.deepEqual(macPasteNote("unread", { key: "ctrl+v", error: "timed out" }), { variant: "warning",
    message: "Your Mac's clipboard could not be read (timed out); pasted from this machine's instead" })
  assert.deepEqual(macPasteNote("unsaved", { key: "ctrl+v", error: "ENOSPC: no space left" }), { variant: "error",
    message: "The picture from your Mac could not be kept here to attach (ENOSPC: no space left); nothing was pasted" }, "a save failure is no clipboard failure, and pastes nothing else")
  assert.deepEqual(macPasteNote("busy", { key: "ctrl+v" }), { variant: "info", message: "Still pasting the picture from your Mac" })
  assert.match(macPasteNote("unseen", { key: "ctrl+v", host: "box" }).message,
    /^Nothing was pasted: over SSH, ctrl\+v reads this machine's clipboard, not your Mac's\. On your Mac run nurelcode companion install box once to paste its pictures here; your terminal's Cmd\+V pastes text$/)
  assert.match(macPasteNote("empty", { key: "" }).message, /: the paste key pastes pictures/, "an unbound key is not named")
})

test("over SSH without a companion the Copy panel leads with the one-time fix, naming the host as the user types it after ssh", () => {
  assert.equal(macHint(sshTarget({ SSH_CONNECTION: "10.237.16.5 52144 10.237.29.42 22" }, "system")),
    "On your Mac run nurelcode companion install 10.237.29.42 once; then plain ssh copies, pastes images and opens the gallery here.")
  assert.match(macHint(sshTarget({ NURELCODE_SSH_HOST: "build-box" }, "system")), /companion install build-box once/, "an ssh config alias as it is")
  assert.match(macHint(sshTarget({ NURELCODE_SSH_HOST: "me@box.lan:2222" }, "system")), /companion install box\.lan once/, "ssh config matches the host alone, never user@ or the port")
})

test("the Copy panel is a picker: arrows or k/j move the highlight, Enter or c copies it, 1-9 copies that item, Esc closes", () => {
  // A service's fields as /services offers them: URL, forward command, port, pid, command, folder.
  const count = 6
  assert.deepEqual(copyPick("down", 0, count), { index: 1 })
  assert.deepEqual(copyPick("j", 1, count), { index: 2 })
  assert.deepEqual(copyPick("up", 2, count), { index: 1 })
  assert.deepEqual(copyPick("k", 1, count), { index: 0 })
  assert.deepEqual(copyPick("up", 0, count), { index: 0 }, "the highlight stops at the first item")
  assert.deepEqual(copyPick("down", count - 1, count), { index: count - 1 }, "and at the last")
  assert.deepEqual(copyPick("end", 0, count), { index: count - 1 })
  assert.deepEqual(copyPick("home", 4, count), { index: 0 })
  assert.deepEqual(copyPick("return", 3, count), { copy: 3 }, "Enter copies the highlighted item, no longer only closes")
  assert.deepEqual(copyPick("c", 2, count), { copy: 2 })
  assert.deepEqual(copyPick("1", 4, count), { copy: 0 }, "a number copies that item wherever the highlight is")
  assert.deepEqual(copyPick("6", 0, count), { copy: 5 })
  assert.equal(copyPick("7", 0, count), undefined, "a number past the list is left alone")
  assert.equal(copyPick("0", 0, count), undefined)
  assert.deepEqual(copyPick("escape", 2, count), { close: true })
  assert.deepEqual(copyPick("escape", 0, 0), { close: true }, "Esc closes an empty panel too")
  assert.equal(copyPick("return", 0, 0), undefined, "nothing to copy")
  assert.equal(copyPick("x", 0, count), undefined, "other keys go elsewhere")
  assert.equal(copyPick(undefined, 0, count), undefined)
  const long = 12
  assert.deepEqual(copyPick("9", 0, long), { copy: 8 }, "1-9 reach the first nine of a longer list")
  assert.deepEqual(copyPick("down", 10, long), { index: 11 }, "the arrows reach the rest")
})

test("Page Up and Page Down scroll long Copy values without moving or copying the selection", () => {
  for (const count of [1, 6]) {
    assert.deepEqual(copyPick("pageup", count - 1, count), { scroll: -1 })
    assert.deepEqual(copyPick("pagedown", count - 1, count), { scroll: 1 })
    assert.deepEqual(copyPick("return", count - 1, count), { copy: count - 1 })
  }
  assert.equal(copyPick("pageup", 0, 0), undefined)
  assert.equal(copyPick("pagedown", 0, 0), undefined)
})

test("the Copy panel's hint names its copy, paging and close keys", () => {
  assert.equal(copyPickHint(6), "↑↓ choose · PgUp/Dn scroll · ⏎ or c copies it · 1–6 copies · esc closes")
  assert.equal(copyPickHint(12), "↑↓ choose · PgUp/Dn scroll · ⏎ or c copies it · 1–9 copies · esc closes")
  assert.equal(copyPickHint(1), "PgUp/Dn scroll · ⏎ or c copies it · esc closes", "one item: nothing to choose")
})
