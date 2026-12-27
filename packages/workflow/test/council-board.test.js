import { test } from "node:test"
import assert from "node:assert/strict"
import { startBoard, nextTurn, recordPost, reopen, removeMember, boardText, memberLabel } from "../src/council-board.js"

const speak = (board, limit, post = { text: "point" }) => {
  const step = nextTurn(board, limit)
  return step.done ? step : { member: step.member, board: recordPost(step.board, step.member, post) }
}

test("members speak in a rotating order and an ask lets the asked member answer next", () => {
  let board = startBoard(["a", "b", "c"])
  const order = []
  for (const post of [{ text: "1" }, { text: "2", ask: "c" }, { text: "3" }, { text: "4" }]) {
    const step = speak(board, 3, post)
    order.push(step.member)
    board = step.board
  }
  assert.deepEqual(order, ["a", "b", "c", "c"], "c answers b's question, then takes its own turn")
  const next = nextTurn(board, 3)
  assert.equal(next.member, "b", "the second cycle rotates: b, c, a")
  assert.equal(next.board.cycle, 2)
})

test("a full cycle of passes ends the discussion, and so does the post limit", () => {
  let board = startBoard(["a", "b"])
  for (const post of [{ text: "x" }, { text: "y" }, { pass: true }, { pass: true }]) board = speak(board, 5, post).board
  assert.equal(nextTurn(board, 5).done, "a full cycle passed without a new point")
  let limited = startBoard(["a", "b"])
  for (let i = 0; i < 4; i++) limited = speak(limited, 2).board
  assert.equal(nextTurn(limited, 2).done, "every member reached the post limit")
})

test("an investigation result reopens the board for one more cycle, and a failed member is skipped", () => {
  let board = startBoard(["a", "b"])
  for (let i = 0; i < 4; i++) board = speak(board, 2).board
  board = reopen(board)
  assert.equal(nextTurn(board, 2).member, "b", "everyone gets one more post, in the next rotation")
  board = removeMember(board, "b")
  assert.equal(nextTurn(board, 2).member, "a")
  assert.equal(nextTurn(removeMember(board, "a"), 2).done, "no member is available")
})

test("members read the board by letter, never by name", () => {
  const letters = { skeptic: "A", glimmer: "B" }
  const text = boardText([
    { seq: 1, member: "skeptic", kind: "opening", verdict: "object", text: "The game never loads.", points: ["blank canvas"], evidence: ["app_view: TypeError"] },
    { seq: 2, member: "glimmer", kind: "discussion", pass: true },
    { seq: 3, member: null, kind: "investigation", text: "Main: the import path was wrong" },
  ], letters)
  assert.match(text, /A \(object\): The game never loads\./)
  assert.match(text, /B passes\./)
  assert.match(text, /Investigation: Main: the import path was wrong/)
  assert.doesNotMatch(text, /skeptic|glimmer/)
  assert.equal(boardText([], letters), "")
  assert.equal(boardText([{ seq: 1, member: "skeptic", text: "old" }, { seq: 2, member: "glimmer", text: "new" }], letters, "skeptic"), "A (you): old\n\nB: new",
    "the reader's own posts are marked when the whole board is sent again")
})

test("member labels run A to Z, then AA, AB and on without a limit, and read on the board like letters", () => {
  assert.deepEqual([0, 2, 25, 26, 27, 51, 52, 701, 702].map(memberLabel), ["A", "C", "Z", "AA", "AB", "AZ", "BA", "ZZ", "AAA"])
  const labels = Array.from({ length: 800 }, (_, index) => memberLabel(index))
  assert.equal(new Set(labels).size, 800)
  assert.ok(labels.every((label) => /^[A-Z]+$/.test(label)))
  const letters = { m26: "AA", m27: "AB" }
  const text = boardText([{ seq: 1, member: "m26", kind: "discussion", text: "Run the tests", askLetter: "AB" }, { seq: 2, member: "m27", kind: "discussion", pass: true }], letters)
  assert.match(text, /^AA: Run the tests\n  asks AB to answer next\n\nAB passes\.$/)
  const board = recordPost(startBoard(["m26", "m27", "m28"]), "m26", { text: "x", ask: "m28" })
  assert.equal(nextTurn(board, 2).member, "m28", "an ask by a label past Z reaches its member")
})
