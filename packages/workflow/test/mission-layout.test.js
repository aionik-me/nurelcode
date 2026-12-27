import { test } from "node:test"
import assert from "node:assert/strict"
import { missionLayout, CARD_HEIGHT } from "../src/ui/layout.js"

test("Mission control picks wide, medium or narrow from width and height", () => {
  assert.deepEqual(missionLayout(160, 46), { mode: "wide", cardsPerRow: 3, cardRows: 3, side: "stack", sideWidth: 53, leftWidth: 106, tabs: [] })
  assert.deepEqual(missionLayout(150, 40).mode, "wide")
  assert.deepEqual(missionLayout(120, 40), { mode: "medium", cardsPerRow: 2, cardRows: 2, side: "tabs", sideWidth: 44, leftWidth: 75, tabs: ["providers", "tasks", "events"] })
  assert.equal(missionLayout(110, 30).mode, "medium")
  assert.equal(missionLayout(109, 30).mode, "narrow")
  assert.deepEqual(missionLayout(160, 24), { mode: "narrow", cardsPerRow: 3, cardRows: 1, side: null, sideWidth: 0, leftWidth: 160, tabs: ["agents", "comms", "providers", "tasks", "events"] })
  assert.equal(missionLayout(80, 24).cardsPerRow, 2)
  assert.equal(missionLayout(60, 24).cardsPerRow, 1)
})

test("layout thresholds are inclusive at each boundary", () => {
  assert.equal(missionLayout(149, 40).mode, "medium")
  assert.equal(missionLayout(150, 39).mode, "medium")
  assert.equal(missionLayout(110, 29).mode, "narrow")
  assert.equal(missionLayout(120, 24).cardsPerRow, 3)
  assert.equal(missionLayout(119, 24).cardsPerRow, 2)
})

test("a large terminal widens the side column, adds cards per row and shows more rows of cards", () => {
  const large = missionLayout(239, 66)
  assert.deepEqual([large.sideWidth, large.leftWidth, large.cardsPerRow, large.cardRows], [71, 167, 3, 6])
  assert.equal(missionLayout(300, 66).sideWidth, 80, "the side column stops growing at 80")
  assert.equal(missionLayout(300, 66).cardsPerRow, 4)
  assert.equal(missionLayout(160, 46).sideWidth, 53, "and never shrinks below 53")
  for (let width = 150; width <= 1000; width++) {
    const layout = missionLayout(width, 66)
    assert.ok(layout.cardsPerRow === 3 || layout.cardsPerRow * 50 + (layout.cardsPerRow - 1) * 2 <= layout.leftWidth, `a fourth card fits only with its gap at ${width}`)
  }
  // Cards leave the comms view 23 rows, a graph four agents tall: header, agents title and key hints take 5.
  for (const height of [30, 40, 46, 66]) {
    const layout = missionLayout(239, height)
    assert.ok(height - 5 - layout.cardRows * CARD_HEIGHT >= 23 || layout.cardRows === 1, `${height} rows`)
  }
})

test("a compact card shows three rows of cards where nine-line cards fit two", () => {
  assert.equal(CARD_HEIGHT, 6, "border, three lines beside the avatar and the chips")
  assert.equal(missionLayout(160, 46).cardRows * missionLayout(160, 46).cardsPerRow, 9, "nine agents in the rows six used to take")
  assert.equal(missionLayout(160, 40).cardRows, 2)
})
