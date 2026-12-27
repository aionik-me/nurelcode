import { test } from "node:test"
import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { assignmentNote, commitNote, mergeSection, productionImpact, reviewNote } from "../src/production-notes.js"
import { peer, team } from "./fixtures/team-mail.js"

// Guidance for work on files that can take an instance down: the coder hears the evidence to gather
// once per task (on its assignment when its paths name such files, else with the first commit that
// touches one), each review of such a candidate gets the production lens, and main's merge decision a
// production impact section. Guidance names checks; it never says one ran.

test("a coder hears the evidence to gather once per task, with the commit that first touches such a file", async (t) => {
  const setup = await team(t)
  assert.equal(await commitNote(setup.store, { taskID: setup.task.id, files: ["src/app.js", "README.md"], key: "call_1" }), undefined, "ordinary files say nothing")
  const text = await commitNote(setup.store, { taskID: setup.task.id, files: ["Dockerfile", "deploy/nginx/shop.conf"], key: "call_2" })
  assert.match(text, /^\[Production\] This change touches files that can take an instance down: Dockerfile \(docker\), deploy\/nginx\/shop\.conf \(nginx\)\. Before you hand it in, gather evidence/)
  assert.match(text, /docker build --check/)
  assert.match(text, /nginx -t -c/)
  assert.match(text, /how it is rolled back .*plainly that it cannot be undone/)
  assert.doesNotMatch(text, /(?:was|were|has been) (?:validated|checked)|checks? passed/, "it never claims a check ran")
  assert.equal(await commitNote(setup.store, { taskID: setup.task.id, files: ["Dockerfile"], key: "call_2" }), text, "the same call reads the same text again")
  assert.equal(await commitNote(setup.store, { taskID: setup.task.id, files: ["fly.toml"], key: "call_3" }), undefined, "once per task")
})

test("a task whose paths name such files hears it with its assignment, frozen, and not again at commit", async (t) => {
  const setup = await team(t)
  const { task } = await peer(setup.store, "coder-b", { paths: ["deploy/nginx.conf", "src/**"] })
  const first = await assignmentNote(setup.store, { taskID: task.id, admissionID: "adm_1" })
  assert.match(first, /deploy\/nginx\.conf \(nginx\)/)
  assert.equal(await assignmentNote(setup.store, { taskID: task.id, admissionID: "adm_1" }), first)
  assert.equal(await commitNote(setup.store, { taskID: task.id, files: ["deploy/nginx.conf"], key: "call_9" }), undefined)
  assert.equal(await assignmentNote(setup.store, { taskID: setup.task.id, admissionID: "adm_2" }), undefined, "a task without such paths gets none")
})

test("a review of such a candidate gets the production lens; others none", async (t) => {
  const setup = await team(t)
  await setup.store.records("reviews").write("review-a.json", { taskID: setup.task.id, candidate: { files: ["db/migrate/20261026_orders.rb", "src/orders.rb"] } })
  await setup.store.records("reviews").write("review-b.json", { taskID: setup.task.id, candidate: { files: ["src/orders.rb"] } })
  const lens = await reviewNote(setup.store, { reviewID: "review-a", admissionID: "adm_a" })
  assert.match(lens, /^Production lens for this change .*db\/migrate\/20261026_orders\.rb \(migration\).*syntax validity.*startup crash risk.*reversibility.*data loss/s)
  assert.equal(await reviewNote(setup.store, { reviewID: "review-b", admissionID: "adm_b" }), undefined)
})

test("production.json's declared paths and package.json's entry point count; the merge section says what to weigh", async (t) => {
  const setup = await team(t)
  await writeFile(path.join(setup.workspace, ".nurel", "production.json"), JSON.stringify({ paths: ["ops/**"], checks: ["api http https://api.example.com/health"] }))
  await writeFile(path.join(setup.workspace, "package.json"), JSON.stringify({ scripts: { start: "node server/index.js" } }))
  const found = await productionImpact(setup.workspace, ["ops/cron.txt", "server/index.js", "server/routes.js"])
  assert.deepEqual(found, [{ file: "ops/cron.txt", kind: "declared" }, { file: "server/index.js", kind: "entry" }])
  const section = mergeSection(found, setup.task)
  assert.match(section, /^Production impact: glm-coder task task-\w+ \(API\) changes files that can take an instance down: ops\/cron\.txt \(declared\), server\/index\.js \(entry\)\.\nWeigh: the reviewer's production lens/)
  assert.match(section, /revert the merge commit and redeploy/)
})
