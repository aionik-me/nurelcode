import { test } from "node:test"
import assert from "node:assert/strict"
import { updateView } from "../src/ui/update-model.js"

const from = { version: "0.7.0-beta.119", commit: "aaaaaaa" }
const to = { version: "0.7.0-beta.120", commit: "bbbbbbb" }

test("/update looks first, and a newer release is offered, never updated without the user's yes", () => {
  assert.deepEqual(updateView({ progress: [], check: true }, from.version), { lines: ["Looking for a newer NurelCode…"], offer: false, restart: false })
  const found = updateView({ progress: [], check: true, result: { state: "available", from, to, commits: ["feat: themes only"] } }, from.version)
  assert.equal(found.offer, true, "it asks")
  assert.equal(found.restart, false)
  assert.equal(found.lines.at(-1), "Update now? NurelCode keeps this session and offers a restart when done.")
  assert.ok(found.lines.some((line) => line.includes("feat: themes only")), "what the release brings shows before the question")
  assert.ok(!found.lines.some((line) => line.includes("Run nurelcode update")), "the dialog asks; it sends no one to the command line")
})

test("an update the user chose shows its progress, then offers the restart; one already current offers nothing", () => {
  const running = updateView({ progress: ["Fetching origin"], check: false }, from.version)
  assert.deepEqual([running.offer, running.restart, running.lines.at(-1)], [false, false, "Fetching origin"])
  const done = updateView({ progress: [], check: false, result: { state: "updated", from, to, changes: [] } }, from.version)
  assert.deepEqual([done.offer, done.restart], [false, true])
  const current = updateView({ progress: [], check: true, result: { state: "current", from } }, from.version)
  assert.deepEqual([current.offer, current.restart, current.lines[0]], [false, false, "NurelCode 0.7.0-beta.119 (aaaaaaa) is already up to date."])
})

test("/update explains a launcher switch and never restarts from the old checkout", () => {
  const plan = { migration: true, from, to, commits: ["Switch launcher"] }
  const preview = updateView({ result: { ...plan, state: "available" } }, from.version)
  assert.equal(preview.offer, true)
  assert.match(preview.lines.at(-1), /Reopen with nurelcode/)
  const switched = updateView({ result: { ...plan, state: "updated", changes: [] } }, from.version)
  assert.equal(switched.restart, false)
})
