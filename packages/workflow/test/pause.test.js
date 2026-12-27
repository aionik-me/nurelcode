import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { matchStep, parsePause, pauseStore } from "../src/pause.js"
import { removeLast } from "./fixtures/remove-last.js"

const todos = [
  { content: "Add the login form", status: "completed", priority: "high" },
  { content: "Wire the login API", status: "pending", priority: "high" },
  { content: "Write login API tests", status: "pending", priority: "medium" },
]

test("only a literal /pause command is a pause command", () => {
  assert.deepEqual(parsePause("/pause Wire the login API"), { action: "arm", step: "Wire the login API" })
  assert.deepEqual(parsePause("/pause   2  "), { action: "arm", step: "2" })
  assert.deepEqual(parsePause("/pause"), { action: "list" })
  assert.deepEqual(parsePause("/pause off"), { action: "clear" })
  assert.deepEqual(parsePause("/pause clear"), { action: "clear" })
  for (const text of ["pause before tests", "/paused now", "please /pause 2", ""]) assert.equal(parsePause(text), undefined, text)
})

test("a step is matched by its number, then exactly, then by a unique fragment; anything ambiguous is refused", () => {
  assert.equal(matchStep(todos, "wire the LOGIN api"), todos[1])
  assert.equal(matchStep(todos, "3"), todos[2])
  assert.equal(matchStep(todos, "tests"), todos[2])
  assert.throws(() => matchStep(todos, "login"), /matches 3 todo steps/)
  assert.throws(() => matchStep(todos, "deploy"), /No todo step matches "deploy"/)
  assert.throws(() => matchStep(todos, "9"), /No todo step matches "9"/)
  assert.throws(() => matchStep([], "anything"), /no todo list/)
  const twins = [{ content: "Deploy", status: "completed" }, { content: " deploy ", status: "pending" }]
  assert.throws(() => matchStep(twins, "deploy"), /matches 2 todo steps/, "two steps with the same wording are ambiguous")
  assert.equal(matchStep(twins, "2"), twins[1], "the number still picks one")
})

test("pauses are armed per session, held when triggered, and consumed on release", async (t) => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-pause-")))
  removeLast(t, directory)
  const store = await pauseStore(directory)
  await store.arm("ses_a", "Wire the login API")
  await store.arm("ses_a", "Wire the login API")
  await store.arm("ses_b", "Write login API tests")
  assert.deepEqual(await store.armed("ses_a"), ["Wire the login API"], "arming is idempotent")
  assert.equal(await store.held("ses_a"), null)
  await store.hold("ses_a", "Wire the login API")
  assert.equal((await store.held("ses_a")).content, "Wire the login API")
  assert.equal(await store.held("ses_b"), null, "sessions are independent")
  assert.equal(await store.release("ses_a"), "Wire the login API")
  assert.deepEqual([await store.held("ses_a"), await store.armed("ses_a")], [null, []], "a released pause is consumed")
  assert.equal(await store.release("ses_a"), undefined)
  await store.clear("ses_b")
  assert.deepEqual(await store.armed("ses_b"), [])
  // Structurally wrong but valid JSON is damage too; it must never silently drop a pause.
  for (const damaged of [{ version: 1, sessions: [] }, { version: 1, sessions: { ses_a: { armed: "x", held: null } } }, { version: 1, sessions: { ses_a: { armed: [], held: { content: 1 } } } }]) {
    await writeFile(path.join(directory, ".nurel", "pauses.json"), JSON.stringify(damaged))
    await assert.rejects(store.arm("ses_a", "Deploy"), /unreadable/, JSON.stringify(damaged))
  }
  await writeFile(path.join(directory, ".nurel", "pauses.json"), "{broken")
  await assert.rejects(store.armed("ses_a"), /unreadable; type \/pause off to reset it/)
  await store.reset()
  assert.deepEqual(await store.armed("ses_a"), [], "a reset starts empty and keeps the damaged file aside")
})
