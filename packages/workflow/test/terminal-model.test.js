import { test } from "node:test"
import assert from "node:assert/strict"
import { cellLook, focusHint, gridOf, keyBytes, pasteBytes, splitAcross, switcherOptions, terminalPalette, typedCommand, wheelBytes, xtermColor } from "../src/ui/terminal-model.js"
import { createScreen } from "../src/ui/terminal-screen.js"

test("a dock's shells take its room less its border, tab row and key hints", () => {
  assert.deepEqual(gridOf({ width: 70, height: 40 }), { cols: 68, rows: 36 })
})


test("split, two shells share the dock's screen area: side by side beside the chat, one above the other below it, or flipped", () => {
  assert.deepEqual(gridOf({ width: 70, height: 40 }, "row"), { cols: 33, rows: 36 })
  assert.deepEqual(gridOf({ width: 70, height: 40 }, "column"), { cols: 68, rows: 17 })
  assert.deepEqual([splitAcross({ side: "right" }), splitAcross({ side: "left" }), splitAcross({ side: "bottom" }), splitAcross({ side: "bottom", full: true })], ["row", "row", "column", "row"])
  assert.deepEqual([splitAcross({ side: "right" }, true), splitAcross({ side: "bottom" }, true)], ["column", "row"])
})

test("the switcher lists open tabs with where they are and what ran, then tabs closed lately, then a new shell or command", () => {
  const open = [
    { key: "t1", title: "zsh", cwd: "/home/me/app", entered: typed("$ git status"), status: "running", screen: { cwd: "/home/me/app/src", title: "" } },
    { key: "t3", title: "npm test", command: "npm test", cwd: "/home/me/app", status: "exited", exitCode: 0, screen: { cwd: "", title: "" } },
  ]
  const closed = [{ key: "t2", title: "zsh", cwd: "/srv/logs", entered: typed("$ tail -f app.log"), closedAt: 1000, screen: undefined }]
  const options = switcherOptions(open, closed, { now: 1000 + 5 * 60000, home: "/home/me", leader: "^g" })
  assert.deepEqual(options.map((option) => [option.title, option.value, option.category, option.description]), [
    ["1 zsh", "open:t1", "Open", "last: git status · ~/app/src"],
    ["2 npm test", "open:t3", "Open", "runs npm test · ~/app · done"],
    ["zsh", "closed:0", "Recently closed", "closed 5m ago · last: tail -f app.log · /srv/logs"],
    ["New shell", "new", "Start", "^g n in the terminal"],
    ["Run a command in a new tab…", "run", "Start", "Its output stays as a tab named by the command · ^g p"],
  ])
  assert.deepEqual(switcherOptions([], []).map((option) => option.description), ["", "Its output stays as a tab named by the command"], "an unbound leader must not advertise a shortcut")
})

test("a shell's last command is read from the rows it was typed on once the shell echoed it; wrapped input joins, a right-hand prompt stays out", () => {
  const screen = createScreen({ cols: 12, rows: 3 })
  screen.write("me@box $ ")
  const from = screen.cursor
  screen.write("echo h")
  // Enter went before the shell echoed the rest; then output scrolled the line away.
  const entered = { rows: screen.view().slice(from.y), x: from.x }
  screen.write("i aaa\r\nhi aaa\r\nme@box $ \r\n\r\n")
  assert.equal(typedCommand(entered), "echo hi aaa")
  assert.equal(typedCommand(typed("❯ git status          main ✓")), "git status")
  assert.equal(typedCommand({ rows: [{ chars: ["漢", "", " ", "$", " ", "l", "s"] }], x: 5 }), "ls", "a wide glyph's filler cell counts as a column")
  assert.deepEqual([typedCommand(undefined), typedCommand({ rows: [], x: 2 })], ["", ""])
})

// The rows a line was typed on after a two-column prompt ("$ ").
function typed(line) {
  return { rows: [{ chars: [...line], wrapped: false }], x: 2 }
}

test("keys, pastes and the wheel send what xterm sends", () => {
  assert.equal(keyBytes({ name: "a", sequence: "a" }), "a")
  assert.equal(keyBytes({ name: "c", ctrl: true, sequence: "\x03" }), "\x03")
  assert.equal(keyBytes({ name: "up" }), "\x1b[A")
  assert.equal(keyBytes({ name: "up" }, { appCursor: true }), "\x1bOA")
  assert.equal(keyBytes({ name: "right", ctrl: true }), "\x1b[1;5C")
  assert.equal(keyBytes({ name: "b", meta: true, sequence: "b" }), "\x1bb")
  assert.equal(keyBytes({ name: "b", meta: true, sequence: "\x1bb" }), "\x1bb", "the native Alt sequence already has its Escape prefix")
  assert.equal(keyBytes({ name: "g", option: true, sequence: "\x1bg" }), "\x1bg")
  assert.equal(keyBytes({ name: "b", meta: true, shift: true, sequence: "\x1bB" }), "\x1bB")
  assert.equal(keyBytes({ name: "é", meta: true, sequence: "\x1bé" }), "\x1bé")
  assert.deepEqual([keyBytes({ name: "return" }), keyBytes({ name: "backspace" }), keyBytes({ name: "tab", shift: true }), keyBytes({ name: "delete" }), keyBytes({ name: "f5" })],
    ["\r", "\x7f", "\x1b[Z", "\x1b[3~", "\x1b[15~"])
  assert.equal(keyBytes({ name: "f7", sequence: "\x1b[18~" }), "\x1b[18~")
  assert.equal(keyBytes({ name: "unknown", sequence: "\x1b[99~" }), undefined, "an unknown escape sequence is not typed as text")
  assert.equal(keyBytes({ name: "unknown", meta: true, sequence: "\x1b[99~" }), undefined, "Alt does not turn an unknown control sequence into text")
  assert.equal(keyBytes({ name: "unknown", meta: true, sequence: "\x1b\x1bb" }), undefined)
  assert.equal(pasteBytes("ls\nrm -rf x\n", { bracketedPaste: true }), "\x1b[200~ls\rrm -rf x\r\x1b[201~")
  assert.equal(pasteBytes("a\x1b[201~b"), "ab", "a paste cannot close the brackets itself")
  assert.equal(wheelBytes("up", { x: 2, y: 3, modes: { mouse: 1000, mouseSGR: true } }), "\x1b[<64;3;4M")
  assert.equal(wheelBytes("down", { x: 0, y: 0, modes: {}, alternate: true }), "\x1b[B\x1b[B\x1b[B")
  assert.deepEqual(wheelBytes("up", { x: 0, y: 0, modes: {} }), { scroll: 3 })
})

test("the shell's colors follow the theme: its text and background, its red and green, xterm's cube beyond sixteen", () => {
  const palette = terminalPalette({ background: "#16171a", text: "#e7e2d4", error: "#ea7565", success: "#9cc777", warning: "#eda54a", info: "#86ade6", primary: "#e8b04a", accent: "#86ade6" })
  assert.deepEqual([palette.fg, palette.bg, palette.colors[1], palette.colors[2]], ["#e7e2d4", "#16171a", "#ea7565", "#9cc777"])
  assert.equal(palette.colors.length, 16)
  assert.deepEqual([xtermColor(196, palette), xtermColor(232, palette), xtermColor(255, palette)], ["#ff0000", "#080808", "#eeeeee"])
  assert.deepEqual(cellLook({ fg: 1, bold: true }, palette).fg, palette.colors[9], "bold brightens the base eight")
  assert.deepEqual(cellLook({ inverse: true }, palette), { fg: "#16171a", bg: "#e7e2d4", bold: undefined, italic: undefined, underline: undefined, strike: undefined })
  assert.equal(cellLook({}, palette, { cursor: true }).bg, "#e7e2d4", "the cursor cell is drawn inverted")
})

test("the dock's hint row starts with where typed keys go and how to move them, as long as its room allows", () => {
  const sentence = (hint) => [hint.status, hint.key && `[${hint.key}]`, hint.label].filter(Boolean).join(" ")
  assert.equal(sentence(focusHint({ focused: true, key: "^x j" })), "typing in terminal · [^x j] or click chat to type there")
  assert.equal(focusHint({ focused: true, key: "^x j" }).cells, "typing in terminal · [^x j] or click chat to type there".length, "the chip is the key and a cell each side")
  assert.equal(sentence(focusHint({ focused: true, key: "^x j", back: "services" })), "typing in terminal · [^x j] or click services to type there", "beside a view the keys go back to it")
  assert.deepEqual([41, 32, 30, 20, 5].map((width) => sentence(focusHint({ focused: true, key: "^x j", width }))),
    ["typing in terminal · [^x j] or click chat", "typing in terminal · [^x j] chat", "terminal · [^x j] chat", "[^x j] chat", "[^x j] chat"], "narrower, it shortens and never vanishes")
  assert.equal(sentence(focusHint({ focused: true })), "typing in terminal · click chat to type there", "without a toggle a click is the way")
  assert.equal(sentence(focusHint({ focused: false, key: "^x j" })), "typing in chat · [^x j] or click to type here")
  assert.equal(sentence(focusHint({ focused: false, key: "^x j", elsewhere: "files" })), "typing in files · [^x j] or click to type here", "it names whichever panel holds them")
  assert.deepEqual([37, 20, 3].map((width) => sentence(focusHint({ focused: false, key: "^x j", width }))), ["typing in chat · [^x j] or click here", "[^x j] or click here", "[^x j] type here"])
  assert.equal(sentence(focusHint({ focused: false })), "typing in chat · click to type here")
})
