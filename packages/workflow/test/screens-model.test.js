import { test } from "node:test"
import assert from "node:assert/strict"
import { CHAT, DOCKED, SCREENS, backScreen, showScreen } from "../src/ui/screens-model.js"

const open = (...names) => names.reduce((router, name) => showScreen(router, typeof name === "string" ? { name } : name), CHAT)

test("one view holds the screen: opening another takes it, whatever was open", () => {
  for (const first of SCREENS) for (const next of SCREENS.filter((name) => name !== first)) {
    const router = open(first === "watch" ? { name: "watch", id: "coder" } : first, next === "watch" ? { name: "watch", id: "coder" } : next)
    assert.equal(router.screen.name, next, `${next} over ${first}`)
    assert.deepEqual(router.below.map((item) => item.name), [first])
  }
  assert.equal(open("changes", "bridge").screen.name, "bridge", "/changes then /bridge shows Bridge alone")
  assert.equal(open("bridge", "changes").screen.name, "changes", "and the other way round")
})

test("Esc returns to the view a screen was opened over, then to the chat", () => {
  const services = open("mission", "services")
  assert.deepEqual(backScreen(services), { screen: { name: "mission" }, below: [] })
  assert.deepEqual(backScreen(backScreen(services)), CHAT)
  const watch = open("workflow", { name: "watch", id: "backend" })
  assert.deepEqual(backScreen(watch).screen, { name: "workflow" }, "a live view opened from the Workflow view returns to it")
  assert.deepEqual(backScreen(open("changes")), CHAT, "a screen opened from the chat returns to it")
  assert.deepEqual(backScreen(CHAT), CHAT)
})

test("a view already below is returned to, never kept twice, and at most four wait", () => {
  assert.deepEqual(open("mission", "services", "mission"), { screen: { name: "mission" }, below: [] })
  assert.deepEqual(open("mission", "workflow", "services", "workflow").below, [{ name: "mission" }])
  const deep = open("mission", "workflow", "council", "bridge", "changes", "services")
  assert.deepEqual(deep.below.map((item) => item.name), ["workflow", "council", "bridge", "changes"])
  const router = open("services")
  assert.equal(showScreen(router, { name: "services" }), router, "opening the view on screen changes nothing")
  assert.deepEqual(open("mission", { name: "watch", id: "a" }, { name: "watch", id: "b" }).below, [{ name: "mission" }, { name: "watch", id: "a" }], "two agents' live views are two views")
})

test("the views beside the docked terminal are full-screen views", () => {
  assert.ok(DOCKED.every((name) => SCREENS.includes(name)))
})
