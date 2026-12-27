import { test } from "node:test"
import assert from "node:assert/strict"
import { EngineError, projectGit } from "../src/engine/index.js"

function fixture() {
  const data = { entries: [{ name: "notes.txt", absolute: "/server/repo/app/notes.txt", path: "notes.txt", type: "file", ignored: false }],
    paths: { worktree: "/server/repo", directory: "/server/repo/app", home: "/private/sdk" }, branch: { branch: "main", default_branch: "release" },
    status: [{ file: "app/notes.txt", status: "modified", additions: 2, deletions: 1 }],
    diff: [{ file: "app/notes.txt", status: "modified", additions: 2, deletions: 1, patch: "the selected patch" }] }
  const calls = []
  const read = (name) => async (parameters, options) => { calls.push({ name, parameters, options }); return { data: data[name] } }
  const client = { file: { list: read("entries") }, path: { get: read("paths") }, vcs: { get: read("branch"), status: read("status"), diff: read("diff") } }
  return { data, calls, client, git: projectGit(client) }
}

test("project Git snapshots own names, scoped changes and the selected patch, with no SDK records", async () => {
  const current = fixture()
  current.data.status.push({ file: "elsewhere/notes.txt", status: "added", additions: 1, deletions: 0 })
  const names = await current.git.entries({ directory: "/captured" })
  const changes = await current.git.changes({ directory: "/captured" })
  const diff = await current.git.diff("notes.txt", { directory: "/captured" })
  assert.deepEqual(names, ["notes.txt"])
  assert.deepEqual(changes, { repo: true, directory: "/server/repo/app", branch: "main", upstream: undefined, ahead: undefined, behind: undefined,
    files: [{ path: "notes.txt", status: "modified", staged: false, added: 2, removed: 1 }] })
  assert.deepEqual(diff, { path: "notes.txt", status: "modified", staged: false, added: 2, removed: 1, patch: "the selected patch" })
  assert.ok(Object.isFrozen(names) && Object.isFrozen(changes) && Object.isFrozen(changes.files) && changes.files.every(Object.isFrozen) && Object.isFrozen(diff))
  current.data.entries[0].name = "SDK changed"
  current.data.status[0].additions = 50
  current.data.diff[0].patch = "SDK changed"
  assert.equal(names[0], "notes.txt")
  assert.equal(changes.files[0].added, 2)
  assert.equal(diff.patch, "the selected patch")
  assert.deepEqual(current.calls.map((call) => call.name), ["entries", "branch", "paths", "status", "paths", "diff"])
  assert.ok(current.calls.every((call) => call.parameters.directory === "/captured"))
  assert.deepEqual(current.calls.at(-1).parameters, { mode: "git", directory: "/captured" })
})

test("a project request captures its directory and cancellation scope before any IO settles", async () => {
  const current = fixture()
  const controller = new AbortController()
  const options = { directory: "/original", signal: controller.signal }
  const pending = current.git.changes(options)
  options.directory = "/later"
  options.signal = new AbortController().signal
  await pending
  assert.equal(current.calls.length, 3)
  assert.ok(current.calls.every((call) => call.parameters.directory === "/original" && call.options.signal === controller.signal))
})

test("the generation maps added rows to untracked and preserves an unavailable branch as unknown", async () => {
  const current = fixture()
  current.client.vcs.get = async () => { throw new Error("optional branch metadata unavailable") }
  current.data.status[0].status = "added"
  current.data.diff[0].status = undefined
  const view = await current.git.changes()
  assert.equal(view.branch, undefined)
  assert.equal(view.files[0].status, "untracked")
  assert.equal((await current.git.diff("notes.txt")).status, "unknown", "the SDK makes diff status optional")
})

test("cancelling the optional branch read cannot turn a cancelled aggregate into success", async () => {
  const current = fixture()
  const held = Promise.withResolvers()
  current.client.vcs.get = () => held.promise
  const controller = new AbortController()
  const pending = current.git.changes({ signal: controller.signal })
  controller.abort(new Error("owned cancellation"))
  held.resolve({ data: { branch: "late branch" } })
  await assert.rejects(pending, (error) => error instanceof EngineError && error.code === "aborted" && error.operation === "project.changes")
})

test("project paths distinguish a POSIX backslash from Windows separators and never suffix-match", async () => {
  for (const [paths, file] of [
    [{ worktree: "/server/repo", directory: "/server/repo/app\\tools" }, "app\\tools/notes.txt"],
    [{ worktree: "C:\\repo", directory: "C:\\repo\\app" }, "app\\notes.txt"],
    [{ worktree: "C:\\repo", directory: "C:\\repo\\app" }, "app/notes.txt"],
  ]) {
    const current = fixture()
    current.data.paths = paths
    current.data.status[0].file = file
    current.data.diff[0].file = file
    assert.equal((await current.git.changes()).files[0].path, "notes.txt")
    assert.equal((await current.git.diff("notes.txt")).patch, "the selected patch")
    assert.equal(await current.git.diff("a/notes.txt"), undefined)
  }
})

test("a filesystem root is outside Git, while a clean repository still has its own empty view", async () => {
  for (const [worktree, directory, repo] of [["/", "/notes", false], ["C:\\", "C:\\notes", false], ["/repo", "/repo", true]]) {
    const current = fixture()
    current.data.paths = { worktree, directory }
    current.data.status = []
    assert.deepEqual(await current.git.changes(), { repo, directory, branch: "main", upstream: undefined, ahead: undefined, behind: undefined, files: [] })
  }
})

test("invalid inputs, cancelled inputs and unavailable diff capability start no SDK read", async () => {
  const current = fixture()
  for (const run of [() => current.git.entries({ directory: null }), () => current.git.changes({ directory: 7 }),
    ...[undefined, "", "/absolute", "../outside", "a/../outside", "./notes.txt", "a//notes", "C:\\absolute"].map((file) => () => current.git.diff(file))])
    await assert.rejects(run, (error) => error instanceof EngineError && error.code === "invalid_input")
  const controller = new AbortController()
  controller.abort()
  for (const run of [() => current.git.entries({ signal: controller.signal }), () => current.git.changes({ signal: controller.signal }), () => current.git.diff("notes.txt", { signal: controller.signal })])
    await assert.rejects(run, (error) => error instanceof EngineError && error.code === "aborted")
  delete current.client.vcs.diff
  await assert.rejects(current.git.diff("notes.txt"), (error) => error instanceof EngineError && error.code === "unsupported_operation" && error.operation === "project.diff")
  assert.equal(current.calls.length, 0)
})

test("malformed project, listing, status and selected diff data stay inside the adapter", async () => {
  for (const data of [undefined, {}, [{ name: 7 }], [{ name: "/absolute" }], [{ name: "a" }, { name: "a" }]]) {
    const current = fixture()
    current.data.entries = data
    await assert.rejects(current.git.entries(), (error) => error instanceof EngineError && error.code === "invalid_response")
  }
  for (const paths of [undefined, {}, { worktree: "repo", directory: "/repo" }, { worktree: "/repo", directory: "/elsewhere" }]) {
    const current = fixture()
    current.data.paths = paths
    await assert.rejects(current.git.changes(), (error) => error instanceof EngineError && error.code === "invalid_response")
  }
  for (const data of [undefined, {}, [null], [{ file: "../outside", additions: 0, deletions: 0, status: "modified" }],
    [{ file: "app/notes.txt", additions: -1, deletions: 0, status: "modified" }], [{ file: "app/notes.txt", additions: 0, deletions: 0, status: "other" }]]) {
    const current = fixture()
    current.data.status = data
    await assert.rejects(current.git.changes(), (error) => error instanceof EngineError && error.code === "invalid_response")
  }
  const current = fixture()
  current.data.diff[0].patch = { native: true }
  await assert.rejects(current.git.diff("notes.txt"), (error) => error instanceof EngineError && error.code === "invalid_response")
})

test("SDK errors become owned operation codes and leave native details only in the opaque cause", async () => {
  for (const [run, code, status] of [
    [async () => ({ response: { status: 503 }, error: { message: "native SDK details" } }), "request_failed", 503],
    [async () => { throw Object.assign(new Error("OpenCode raw error"), { response: { status: 404 } }) }, "not_found", 404],
    [async () => { throw Object.assign(new Error("native abort"), { name: "AbortError" }) }, "aborted", undefined],
  ]) {
    const current = fixture()
    current.client.file.list = run
    await assert.rejects(current.git.entries(), (error) => {
      assert.ok(error instanceof EngineError)
      assert.equal(error.code, code)
      assert.equal(error.status, status)
      assert.equal(error.operation, "project.entries")
      assert.doesNotMatch(error.message, /OpenCode|native SDK|raw error/)
      assert.ok(error.cause)
      return true
    })
  }
})

test("project reads do not retain settled snapshots between refreshes", async () => {
  const current = fixture()
  assert.equal((await current.git.changes()).files[0].added, 2)
  current.data.status[0].additions = 9
  assert.equal((await current.git.changes()).files[0].added, 9)
  assert.equal(current.calls.length, 6)
})
