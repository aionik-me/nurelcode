import { test } from "node:test"
import assert from "node:assert/strict"
import { BRIDGE_SIDE_MIN, bridgeColumns } from "../src/ui/bridge-model.js"

test("the Bridge view's columns fit the screen: the message beside the conversation only while it has room, never a negative width", () => {
  assert.deepEqual(bridgeColumns(140), { list: 77, side: 62 })
  assert.deepEqual(bridgeColumns(80), { list: 44, side: 35 }, "80x24")
  assert.deepEqual(bridgeColumns(70), { list: 40, side: 29 })
  for (const width of [64, 50, 40, 30, 1]) {
    const columns = bridgeColumns(width)
    assert.deepEqual(columns, { list: width, side: 0 }, `${width} columns: the conversation alone`)
  }
  for (let width = 1; width <= 200; width++) {
    const columns = bridgeColumns(width)
    assert.ok(columns.side === 0 || columns.side >= BRIDGE_SIDE_MIN, `${width}: a side of ${columns.side}`)
    assert.ok(columns.list + (columns.side ? columns.side + 1 : 0) <= width, `${width}: wider than the screen`)
  }
})
