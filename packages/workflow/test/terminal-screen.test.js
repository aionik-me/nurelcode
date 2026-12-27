import { test } from "node:test"
import assert from "node:assert/strict"
import { createScreen, runsOf } from "../src/ui/terminal-screen.js"

test("a shell's output lands in rows: wrapping, colors, wide glyphs and the answers it asks for", () => {
  const replies = []
  const screen = createScreen({ cols: 12, rows: 3, reply: (text) => replies.push(text), colors: () => ({ bg: "#16171a" }) })
  screen.write("0123456789abcd\r\n")
  assert.deepEqual(screen.text(), ["0123456789ab", "cd", ""])
  assert.equal(screen.view()[0].wrapped, true)
  screen.write("\x1b[31mred\x1b[0m \x1b[38;5;208mo\x1b[38;2;10;20;30mr\x1b[0m 漢!")
  const runs = runsOf(screen.view()[2], 12, screen.cursor.x)
  assert.deepEqual(runs.map((run) => [run.text, screen.styleOf(run.style).fg ?? null]), [["red", 1], [" ", null], ["o", 208], ["r", "#0a141e"], [" 漢!", null], [" ", null], [" ", null]])
  assert.equal(runs[5].cursor, true)
  assert.equal(screen.cursor.x, 10, "the wide glyph took two cells")
  screen.write("\x1b[6n\x1b]11;?\x07\x1b[c")
  assert.deepEqual(replies, ["\x1b[3;11R", "\x1b]11;rgb:1616/1717/1a1a\x1b\\", "\x1b[?62;22c"])
})

test("lines scrolled off the main screen are kept; a full-screen program's screen is not, and leaving it restores the shell's", () => {
  const screen = createScreen({ cols: 10, rows: 3, scrollback: 4 })
  for (let i = 0; i < 8; i++) screen.write(`line ${i}\r\n`)
  assert.equal(screen.history, 4, "the scrollback keeps its limit")
  assert.deepEqual(screen.text(), ["line 6", "line 7", ""])
  assert.deepEqual(screen.text(2), ["line 4", "line 5", "line 6"])
  screen.write("\x1b[?1049h\x1b[2J\x1b[Hvim\x1b[3;2H~")
  assert.equal(screen.alternate, true)
  assert.deepEqual(screen.text(), ["vim", "", " ~"])
  screen.write("\x1b[?1049l")
  assert.deepEqual(screen.text(), ["line 6", "line 7", ""])
  assert.deepEqual([screen.cursor.x, screen.cursor.y], [0, 2])
})

test("a scroll region scrolls alone, and inserted or deleted lines never reach the scrollback", () => {
  const screen = createScreen({ cols: 8, rows: 4 })
  screen.write("top\r\na\r\nb\r\nbottom")
  screen.write("\x1b[2;3r\x1b[3;1H\nc")
  assert.deepEqual(screen.text(), ["top", "b", "c", "bottom"])
  screen.write("\x1b[r\x1b[1;1H\x1b[M")
  assert.deepEqual(screen.text(), ["b", "c", "bottom", ""])
  assert.equal(screen.history, 0)
})

test("a smaller screen moves rows above the cursor into the scrollback and a larger one brings them back", () => {
  const screen = createScreen({ cols: 10, rows: 4 })
  screen.write("one\r\ntwo\r\nthree\r\nfour")
  screen.resize(6, 2)
  assert.deepEqual(screen.text(), ["three", "four"])
  assert.equal(screen.history, 2)
  screen.resize(10, 4)
  assert.deepEqual(screen.text(), ["one", "two", "three", "four"])
  assert.deepEqual([screen.cursor.x, screen.cursor.y], [4, 3])
})

test("sequences split across chunks, line drawing and modes the keys depend on", () => {
  const screen = createScreen({ cols: 10, rows: 2 })
  screen.write("\x1b[")
  screen.write("?1h\x1b[?2004h\x1b(0lqk\x1b(B\x1b]0;my ti")
  screen.write("tle\x1b\\")
  assert.deepEqual([screen.modes.appCursor, screen.modes.bracketedPaste, screen.title], [true, true, "my title"])
  assert.equal(screen.text()[0], "┌─┐")
})

test("a screen kept for a reopened tab keeps its text and drops the old program's full-screen view, modes and colors", () => {
  const screen = createScreen({ cols: 20, rows: 4 })
  screen.write("$ make\r\nbuilt ok")
  screen.write("\x1b[?2004h\x1b[?1000h\x1b[31m\x1b[?1049h\x1b[2Jvim")
  screen.resume("-- reopened --")
  assert.equal(screen.alternate, false)
  assert.deepEqual([screen.modes.bracketedPaste, screen.modes.mouse], [false, 0])
  assert.deepEqual(screen.text(), ["$ make", "built ok", "-- reopened --", ""])
  assert.equal(screen.styleOf(screen.view()[2].styles[0]).dim, true, "the note is dim")
  screen.write("$ ")
  assert.equal(screen.styleOf(screen.view()[3].styles[0]).fg, undefined, "the new shell writes in the default colors")
})

// Work the screen did for one write, in cells and rows touched and tab stops stepped: a sequence
// may ask for a billion repeats, and the screen must do no more than it can show.
const bound = (screen, text) => (text.length + 1) * (screen.cols + screen.rows) * 4

test("a repeat count larger than the screen does no more work than the screen holds", () => {
  const screen = createScreen({ cols: 80, rows: 24 })
  for (const final of "@ABCDEFGIZJKLMPSTXbd`aefgr".split("")) {
    const sequence = `\x1b[1000000000${final}`
    const before = screen.work
    screen.write(sequence)
    assert.ok(screen.work - before <= bound(screen, sequence), `CSI n ${final} did ${screen.work - before} steps`)
  }
  screen.write("\x1b[H\x1b[1000000000I")
  assert.equal(screen.cursor.x, 79, "the tabs stop at the last column")
  screen.write("\x1b[1000000000Z")
  assert.equal(screen.cursor.x, 0)
})

test("an unterminated device control or application string ends at the next escape, CAN or SUB, or at its limit", () => {
  const screen = createScreen({ cols: 20, rows: 3 })
  screen.write("\x1bPbinary junk\x1b[31mshown")
  assert.equal(screen.text()[0], "shown", "an escape not followed by a backslash leaves the string and is read")
  assert.equal(screen.styleOf(screen.view()[0].styles[0]).fg, 1)
  screen.write("\r\n\x1b_apc\x18after CAN\r\n\x1b^pm\x1aafter SUB")
  assert.deepEqual(screen.text().slice(1), ["after CAN", "after SUB"])
  const long = createScreen({ cols: 20, rows: 2 })
  long.write(`\x1bX${"x".repeat(200000)}`)
  long.write("\r\nvisible")
  assert.equal(long.text().at(-1), "visible", "a string past its limit gives up")
  const kitty = createScreen({ cols: 20, rows: 2 })
  kitty.write("\x1b_Gf=100;AAAA\x1b\\ok")
  assert.equal(kitty.text()[0], "ok", "a terminated string is still dropped whole")
})

test("a folder whose name has a bad percent-escape keeps its raw path, and the rest of the output is read", () => {
  const screen = createScreen({ cols: 20, rows: 2 })
  screen.write("\x1b]7;file://host/tmp/100%zz%20done\x07after")
  assert.equal(screen.cwd, "/tmp/100%zz done")
  assert.equal(screen.text()[0], "after")
  screen.write("\x1b]7;file://host/tmp/%E2%9C%93%ff\x07")
  assert.equal(screen.cwd, "/tmp/✓�", "bytes that are not UTF-8 decode to a replacement")
})

test("control characters never reach the cells, the title or the folder", () => {
  const screen = createScreen({ cols: 20, rows: 2 })
  screen.write("a\u009b31mb\u0085c")
  assert.equal(screen.text()[0], "a31mbc", "C1 controls are not drawn")
  screen.write("\x1b]0;evil\u009b2J\x1b[31mtitle\x07")
  assert.equal(screen.title, "evil2J")
  screen.write("\x1b]7;file://h/tmp/%1b%5b2J%07x\x07")
  assert.equal(screen.cwd, "/tmp/[2Jx")
})

test("joined emoji and an emoji variation selector take the cells the outer terminal gives them, and marks are capped", () => {
  const screen = createScreen({ cols: 20, rows: 2 })
  screen.write("👨‍👩‍👧|")
  assert.deepEqual([screen.view()[0].chars.slice(0, 3), screen.cursor.x], [["👨‍👩‍👧", "", "|"], 3])
  screen.write("\r\n❤️|")
  assert.deepEqual([screen.view()[1].chars.slice(0, 3), screen.cursor.x], [["❤️", "", "|"], 3], "VS16 widens a narrow symbol to two cells")
  const marks = createScreen({ cols: 4, rows: 1 })
  marks.write(`e${"́".repeat(100000)}x`)
  assert.ok(marks.view()[0].chars[0].length <= 32, "a cell keeps a bounded number of marks")
  assert.equal(marks.view()[0].chars[1], "x")
})

test("no input makes write throw or do more work than the screen holds (fuzz)", () => {
  const alphabet = ["\x1b", "[", "]", "P", "_", "^", "X", "\\", "\x07", "\x18", "\x1a", ";", ":", "?", ">", "=", "<", " ", "!", "(", ")", "0", "1", "9", "%", "z", "m", "H", "J", "K",
    "r", "I", "Z", "b", "@", "L", "M", "S", "T", "h", "l", "7", "8", "c", "\r", "\n", "\t", "\b", "́", "‍", "️", "👩", "漢", "\u009b", "\u0085", "\x0e", "\x0f", "x"]
  const finals = Array.from({ length: 0x7f - 0x40 }, (_, index) => String.fromCharCode(0x40 + index))
  // A fixed seed: the same few thousand inputs on every run.
  const random = ((seed) => () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648)(7)
  const pick = (list) => list[Math.floor(random() * list.length)]
  const adversarial = [...finals.flatMap((final) => ["", "?", ">", "=", " ", "!"].map((marker) => `\x1b[${marker}99999999999999;99999999999${final}`)),
    "\x1b]7;file:///%zz%\x07", "\x1b]7;file:///%\x07", "\x1b]0;\u009b\x1b\\", `\x1b[${"9".repeat(300)}m`, `\x1b${" ".repeat(10000)}x`, `\x1b[${";".repeat(300)}H`, `x${"́".repeat(5000)}`,
    `\x1b[38;2;${"9".repeat(40)};1;1m`, "\x1b[38:2::1:2:3m", "\x1b[4:9m", "\x1b[?1049h\x1b[?1049h\x1b[?1049l", "\x1b[999;1r\x1b[5L\x1b[5M", "\x1bc\x1b[?6h\x1b[999;999H\x1b[6n"]
  const inputs = [...adversarial, ...Array.from({ length: 3000 }, () => Array.from({ length: 1 + Math.floor(random() * 40) }, () => pick(alphabet)).join(""))]
  for (const size of [[1, 1], [2, 3], [80, 24]]) {
    const screen = createScreen({ cols: size[0], rows: size[1], scrollback: 50, reply: () => {} })
    for (const input of inputs) {
      const before = screen.work
      assert.doesNotThrow(() => screen.write(input), `write(${JSON.stringify(input)})`)
      assert.ok(screen.work - before <= bound(screen, input), `write(${JSON.stringify(input).slice(0, 80)}) did ${screen.work - before} steps`)
      if (random() < 0.01) screen.resize(1 + Math.floor(random() * 90), 1 + Math.floor(random() * 30))
    }
    const shown = screen.view().flatMap((row) => row.chars)
    assert.ok(shown.every((cell) => !/[\u0000-\u001f\u007f-\u009f]/.test(cell) && cell.length <= 32))
    assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(screen.title + screen.cwd))
  }
})
