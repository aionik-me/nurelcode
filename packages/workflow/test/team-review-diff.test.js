import { test } from "node:test"
import assert from "node:assert/strict"
import { access, writeFile } from "node:fs/promises"
import path from "node:path"
import { createReviewExecution } from "../src/team-review-execution.js"
import { bindReviewInput } from "../src/team-review-input.js"
import { changedFiles, checkReviewLocations, createReviewDiff } from "../src/team-review-diff.js"
import { reviewTask } from "./fixtures/review-task.js"
import { runGit } from "../src/team-worktree.js"

async function active(t, options) {
  const setup = await reviewTask(t, options)
  const execution = createReviewExecution(setup.store)
  const claim = await execution.acquire(setup.review.id)
  t.after(() => execution.release(claim.ticket, { interrupted: true }).catch(() => {}))
  await setup.state("reviewing")
  const intent = await execution.beginCreation(claim.ticket)
  await execution.confirmSession(claim.ticket, { ...intent.intent, id: "ses_review" })
  await setup.store.registerReviewer({ sessionID: "ses_review", directory: setup.review.directory, agent: "code-review" })
  const input = await execution.admit(claim.ticket, { text: "Review candidate", system: "Frozen reviewer", planNotes: false })
  await execution.dispatch(claim.ticket)
  const actor = await setup.store.actor({ sessionID: "ses_review", directory: setup.review.directory })
  await bindReviewInput({ store: setup.store, reviewRunner: execution, directory: actor.directory }, { sessionID: actor.sessionID, agent: actor.agent, model: input.payload.model },
    { message: { role: "user", id: "msg_review", sessionID: actor.sessionID }, parts: input.payload.parts })
  const pending = { info: { id: "msg_assistant", role: "assistant", sessionID: actor.sessionID, parentID: "msg_review", agent: actor.agent,
    providerID: input.payload.model.providerID, modelID: input.payload.model.modelID, time: {} },
  parts: [{ type: "tool", tool: "workflow_review_diff", callID: "call_diff", state: { status: "running" } }] }
  const client = { session: { async messages() { return { data: [pending] } } } }
  const read = createReviewDiff({ store: setup.store, reviewRunner: execution, client })
  return { ...setup, actor, read: (args) => read(actor, args, { tool: "workflow_review_diff", callID: "call_diff" }) }
}

test("review diff exposes the exact immutable base and candidate, independent of mutable checkout files", async (t) => {
  const setup = await active(t)
  const files = await setup.read({})
  assert.equal(files.kind, "changed-files")
  assert.deepEqual(JSON.parse(files.text.trim()), { status: "M", path: "src/api/app.js" })
  await writeFile(path.join(setup.review.directory, "src/api/app.js"), "UNCOMMITTED EDIT\n")
  const patch = await setup.read({ path: "src/api/app.js" })
  assert.equal(patch.base.commit, setup.task.baseCommit)
  assert.deepEqual(patch.candidate, setup.review.candidate)
  assert.match(patch.text, /-base\n\+candidate/)
  assert.doesNotMatch(patch.text, /UNCOMMITTED/)
  assert.equal(patch.nextOffset, null)
  assert.equal((await setup.read({ path: "src/api/*.js" })).text, "", "pathspec metacharacters are literal")
})

// One filename that is not UTF-8 made the listing throw, so the reviewer saw none of the change list.
test("a filename that is not UTF-8 is listed with its exact bytes beside the others", async (t) => {
  const setup = await reviewTask(t)
  const { spawnSync } = await import("node:child_process")
  const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: setup.workspace, input: "note\n", encoding: "utf8" }).stdout.trim()
  const name = Buffer.concat([Buffer.from("src/api/caf"), Buffer.from([0xe9]), Buffer.from(".txt")])
  const index = path.join(setup.workspace, ".git", "listing-index")
  const env = { ...process.env, GIT_INDEX_FILE: index }
  spawnSync("git", ["read-tree", setup.review.base.commit], { cwd: setup.workspace, env })
  spawnSync("git", ["update-index", "-z", "--index-info"], { cwd: setup.workspace, env, input: Buffer.concat([Buffer.from(`100644 ${blob}\t`), name, Buffer.from([0])]) })
  spawnSync("git", ["update-index", "--add", "--cacheinfo", `100644,${blob},src/api/plain.txt`], { cwd: setup.workspace, env })
  const tree = spawnSync("git", ["write-tree"], { cwd: setup.workspace, env, encoding: "utf8" }).stdout.trim()
  const listing = spawnSync("git", ["diff", "--name-status", "-z", "--no-renames", setup.review.base.commit, tree], { cwd: setup.workspace }).stdout
  const lines = []
  for await (const line of changedFiles([listing])) lines.push(JSON.parse(line.toString("utf8")))
  assert.deepEqual(lines.map((line) => line.status), ["A", "A"])
  const odd = lines.find((line) => line.pathBase64)
  assert.deepEqual(Buffer.from(odd.pathBase64, "base64"), name)
  assert.equal(odd.path, "src/api/caf�.txt")
  assert.match(odd.warning, /not UTF-8/)
  assert.deepEqual(lines.find((line) => !line.pathBase64), { status: "A", path: "src/api/plain.txt" })
})

test("structured citations resolve the selected immutable side, include real callers and reject invented lines", async (t) => {
  const setup = await active(t, { baseText: "before\nremoved\n", candidateText: "only", baseFiles: { "caller.js": "call()\n" } })
  const check = issues => checkReviewLocations(setup.workspace, setup.review, issues)
  const file = "src/api/app.js"
  await writeFile(path.join(setup.review.directory, file), "not\nthe\ncommit\n")
  await check([{ file, line: 1 }, { file, line: 2, side: "base" }, { file: "caller.js", line: 1 }])
  await assert.rejects(check([{ file, line: 2 }, { file: "caller.js", line: 2 }]), /line count 1.*line count 1/)
  await assert.rejects(check([{ file: "missing.js" }]), /not a file/)
  await assert.rejects(check([{ file: "../caller.js" }]), /relative paths/)
  await assert.rejects(check([{ file: "*.js" }]), /not a file/)
})

test("a patch page stops before the next hunk when both hunks cannot fit", async (t) => {
  const rows = Array.from({ length: 50 }, (_, i) => "line " + i + " abcdefghijklmnop\n")
  const setup = await active(t, { baseText: rows.join(""), candidateText: rows.with(6, "changed\n").with(40, "updated\n").join("") })
  const full = await setup.read({ path: "src/api/app.js" })
  const split = full.text.lastIndexOf("\n@@ ") + 1
  assert.ok(split >= 256)
  const first = await setup.read({ path: full.path, limit: split + 54 })
  const second = await setup.read({ path: full.path, offset: first.nextOffset })
  assert.equal(first.nextOffset, split)
  assert.match(second.text, /^@@ /)
  assert.equal(first.text + second.text, full.text)
})

test("bounded byte pages preserve Unicode and reconstruct the exact Git patch", async (t) => {
  const setup = await active(t, { candidateText: Array.from({ length: 60 }, (_, index) => `const token${index} = "λ🙂value";\n`).join("") })
  const pages = []
  let offset = 0
  do {
    const page = await setup.read({ path: "src/api/app.js", offset, limit: 257 })
    assert.ok(Buffer.byteLength(page.text) <= 257)
    assert.doesNotMatch(page.text, /�/)
    if (page.nextOffset !== null) assert.ok(page.nextOffset > offset)
    pages.push(page.text)
    offset = page.nextOffset
  } while (offset !== null)
  assert.ok(pages.length > 1)
  const expected = await setup.git(["--literal-pathspecs", "-c", "core.quotePath=true", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--patch", "--unified=3", setup.review.base.commit, setup.review.candidate.commit, "--", "src/api/app.js"])
  assert.equal(pages.join("").trim(), expected)
})

test("project diff and textconv commands never execute during review diff reads", async (t) => {
  const setup = await active(t)
  const marker = path.join(setup.workspace, ".nurel/diff-command-ran")
  await writeFile(path.join(setup.workspace, ".git/info/attributes"), "src/api/app.js diff=spy\n")
  const command = `touch '${marker}'`
  await setup.git(["config", "diff.spy.command", command])
  await setup.git(["config", "diff.spy.textconv", command])
  assert.match((await setup.read({ path: "src/api/app.js" })).text, /\+candidate/)
  await assert.rejects(access(marker), { code: "ENOENT" })
})

test("repository diff prefix settings cannot change the review patch format", async (t) => {
  const setup = await active(t)
  await setup.git(["config", "diff.noprefix", "true"])
  await setup.git(["config", "diff.srcPrefix", "before/"])
  await setup.git(["config", "diff.dstPrefix", "after/"])
  const page = await setup.read({ path: "src/api/app.js" })
  assert.match(page.text, /^diff --git a\/src\/api\/app.js b\/src\/api\/app.js\n/)
  assert.match(page.text, /\n--- a\/src\/api\/app.js\n\+\+\+ b\/src\/api\/app.js\n/)
})

test("one invalid source byte cannot make later UTF-8 pages lossy", async (t) => {
  const setup = await active(t, { candidateText: Buffer.concat([Buffer.from("x".repeat(200) + "\n"), Buffer.from([255]), Buffer.from(" padding " + "🙂".repeat(2200) + "\n")]) })
  const expected = await runGit(setup.workspace, ["--literal-pathspecs", "diff", "--text", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--patch", "--unified=3", setup.review.base.commit, setup.review.candidate.commit, "--", "src/api/app.js"])
  const invalid = expected.indexOf(255)
  const limit = expected.indexOf(Buffer.from("🙂")) + 1
  assert.ok(limit > invalid + 4, "invalid byte is inside the page, away from its trailing UTF-8 boundary")
  assert.ok(limit >= 256 && limit <= 32768, "fixture page includes one byte of the first emoji")
  const pages = []
  const encodings = []
  let offset = 0
  do {
    const page = await setup.read({ path: "src/api/app.js", offset, limit })
    encodings.push(page.encoding)
    const bytes = page.bytesBase64 ? Buffer.from(page.bytesBase64, "base64") : Buffer.from(page.text)
    pages.push(bytes)
    if (page.nextOffset !== null) assert.equal(page.nextOffset, offset + bytes.length)
    offset = page.nextOffset
  } while (offset !== null)
  assert.equal(encodings[0], "utf-8-lossy")
  assert.ok(encodings.length > 2)
  assert.ok(encodings.slice(1).every((encoding) => encoding === "utf-8"), "subsequent pages begin on valid UTF-8 boundaries")
  assert.deepEqual(Buffer.concat(pages), expected)
})

test("binary replacement previews have a bounded serialized size and preserve full page evidence", async (t) => {
  const setup = await active(t, { candidateText: Buffer.concat([Buffer.from([255]), Buffer.alloc(40000)]) })
  const page = await setup.read({ path: "src/api/app.js", limit: 32768 })
  assert.equal(page.encoding, "utf-8-lossy")
  assert.ok(Buffer.byteLength(JSON.stringify(page.text)) <= 8192)
  assert.equal(page.textTruncated, true)
  assert.match(page.warning, /preview/i)
  const bytes = Buffer.from(page.bytesBase64, "base64")
  assert.equal(bytes.length, 32768)
  assert.equal(page.nextOffset, bytes.length)
  assert.ok(Buffer.byteLength(JSON.stringify(page)) < 65536, "base64 evidence plus preview stays bounded")
})

test("binary attributes cannot hide a tracked source patch from the reviewer", async (t) => {
  for (const location of ["info", "worktree", "configured"]) {
    const setup = await active(t)
    const filename = location === "info" ? path.join(setup.workspace, ".git/info/attributes")
      : location === "worktree" ? path.join(setup.workspace, ".gitattributes") : path.join(setup.workspace, ".nurel/review-attributes")
    await writeFile(filename, "src/api/app.js -diff\n")
    if (location === "configured") await setup.git(["config", "core.attributesFile", filename])
    const patch = await setup.read({ path: "src/api/app.js" })
    assert.match(patch.text, /-base\n\+candidate/, location)
    assert.doesNotMatch(patch.text, /Binary files.*differ/)
  }
})

test("changed filenames round-trip literally through JSON records, including Unicode and control characters", async (t) => {
  const names = ["café.js", "tab\tname.js", "line\nname.js", 'quote"name.js']
  const setup = await active(t, { candidateFiles: Object.fromEntries(names.map((name) => [name, "Added source\n"])) })
  const files = await setup.read({})
  assert.equal(files.format, "jsonl")
  const entries = files.text.trim().split("\n").map((line) => JSON.parse(line))
  for (const name of names) {
    const entry = entries.find((entry) => entry.path === `src/api/${name}`)
    assert.equal(entry?.status, "A")
    assert.match((await setup.read({ path: entry.path })).text, /\+Added source/)
  }
})

test("non-UTF8 patch bytes remain inspectable with an explicit warning and lossless evidence", async (t) => {
  const setup = await active(t, { candidateText: Buffer.from(`${"Latin-1 café.\n".repeat(80)}`, "latin1") })
  const pages = []
  let offset = 0
  let warned = false
  do {
    const page = await setup.read({ path: "src/api/app.js", offset, limit: 257 })
    if (page.encoding === "utf-8-lossy") {
      assert.match(page.warning, /UTF-8/)
      assert.equal(typeof page.bytesBase64, "string")
      warned = true
    }
    const bytes = page.bytesBase64 ? Buffer.from(page.bytesBase64, "base64") : Buffer.from(page.text)
    assert.ok(bytes.length <= 257)
    if (page.nextOffset !== null) assert.equal(page.nextOffset, offset + bytes.length)
    pages.push(bytes)
    offset = page.nextOffset
  } while (offset !== null)
  const expected = await runGit(setup.workspace, ["--literal-pathspecs", "diff", "--text", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--patch", "--unified=3", setup.review.base.commit, setup.review.candidate.commit, "--", "src/api/app.js"])
  assert.ok(warned)
  assert.deepEqual(Buffer.concat(pages), expected)
})

test("invalid scope, moved pins and finished review authority are refused", async (t) => {
  const setup = await active(t)
  for (const args of [{ path: "../app.js" }, { path: "/etc/passwd" }, { path: "src//app.js" }, { path: "x\0y" }, { offset: -1 }, { limit: 1000000 }])
    await assert.rejects(setup.read(args), /Invalid review diff/)
  await setup.git(["update-ref", setup.review.candidate.ref, setup.task.baseCommit])
  await assert.rejects(setup.read({}), /candidate|pin/i)
  await setup.git(["update-ref", setup.review.candidate.ref, setup.review.candidate.commit])
  await setup.state("approved")
  await assert.rejects(setup.read({}), /Review|review/)
})

test("a diff larger than the old Git output buffer still returns a bounded first page", async (t) => {
  const setup = await active(t, { candidateText: `const giant = "${"x".repeat(9 * 1024 * 1024)}";\n` })
  const page = await setup.read({ path: "src/api/app.js" })
  assert.ok(Buffer.byteLength(page.text) <= 8192)
  assert.ok(page.nextOffset > 0)
  assert.match(page.text, /\+const giant/)
})

test("a second opinion needs a patch, and unavailable inference leaves immutable diff evidence usable", async (t) => {
  const setup = await active(t)
  await assert.rejects(setup.read({ question: "Could the request fail?" }), /patch path/)
  const page = await setup.read({ path: "src/api/app.js", question: "Could the request fail?" })
  assert.match(page.text, /-base\n\+candidate/)
  assert.match(page.opinion.unavailable, /Cannot verify/)
  assert.equal((await setup.read({ path: "src/api/app.js" })).opinion, undefined)
})
