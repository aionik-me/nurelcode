import { test } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { EngineError, tuiRuntime } from "../src/engine/ui.js"

const filesOf = (client) => tuiRuntime({ app: { version: "1.19.4" }, keymap: {}, renderer: new EventEmitter(), client }).files

test("file listings are owned snapshots, with no remote absolute path, SDK extras or a folder's trailing slash", async () => {
  const nodes = [{ name: "notes.txt", path: "notes.txt", absolute: "/remote/notes.txt", type: "file", ignored: false, extra: true },
    { name: "src", path: "src/", type: "directory" }]
  const calls = []
  const files = filesOf({ file: { list(parameters, options) { calls.push({ parameters, options }); return Promise.resolve({ data: nodes }) } } })
  const options = { directory: "/captured scope" }
  const pending = files.list("", options)
  assert.equal(calls.length, 1, "the SDK operation starts immediately")
  options.directory = "/later scope"
  const listed = await pending
  assert.deepEqual(calls[0], { parameters: { path: ".", directory: "/captured scope" }, options: undefined })
  assert.deepEqual(listed, [{ name: "notes.txt", path: "notes.txt", type: "file", ignored: false }, { name: "src", path: "src", type: "directory", ignored: false }])
  assert.ok(Object.isFrozen(listed) && listed.every(Object.isFrozen))
  nodes[0].name = "mutated SDK node"
  nodes.push({ name: "other" })
  assert.equal(listed[0].name, "notes.txt")
  assert.equal(listed.length, 2)
})

test("listings and search leave out the runtime's own project folder at any depth and in any case; a path named outright still reads", async () => {
  const listed = { "": [{ name: ".opencode", path: ".opencode/", type: "directory", ignored: true }, { name: "src", path: "src/", type: "directory" }, { name: "notes.txt", path: "notes.txt", type: "file" }],
    src: [{ name: ".OpenCode", path: "src/.OpenCode/", type: "directory" }, { name: "main.js", path: "src/main.js", type: "file" }],
    ".opencode": [{ name: "plans", path: ".opencode/plans/", type: "directory" }, { name: "package.json", path: ".opencode/package.json", type: "file" }] }
  const reads = []
  const files = filesOf({
    file: { list: async ({ path }) => ({ data: listed[path === "." ? "" : path] }), read: async ({ path }) => { reads.push(path); return { data: { type: "text", content: "{}" } } } },
    find: { files: async () => ({ data: [".opencode/", ".opencode/plans/plan.md", "src/.opencode/agents/a.md", "src/opencode-notes.md", "notes.txt"] }) },
  })
  assert.deepEqual((await files.list("")).map((node) => node.path), ["src", "notes.txt"])
  assert.deepEqual((await files.list("src")).map((node) => node.path), ["src/main.js"])
  assert.deepEqual(await files.list(".opencode"), [], "its own entries are hidden even when the folder is listed by name")
  assert.deepEqual(await files.search("opencode"), ["src/opencode-notes.md", "notes.txt"], "only the folder itself is hidden, not a name that merely contains it")
  assert.deepEqual(await files.read(".opencode/package.json"), { kind: "text", text: "{}" })
  assert.deepEqual(reads, [".opencode/package.json"])
})

test("display reads own their text and binary views, preserving bytes without exposing SDK encoding", async () => {
  const replies = [{ type: "text", content: "  displayed é\r\n", patch: { private: true } },
    { type: "text", content: Buffer.from([0, 255, 128, 13, 10]).toString("base64"), encoding: "base64", mimeType: "image/png" },
    { type: "binary", content: "", mimeType: "application/zip" }, { type: "text", content: "a\0b" }]
  const files = filesOf({ file: { read: async () => ({ data: replies.shift() }) } })
  const text = await files.read("notes.txt")
  assert.deepEqual(text, { kind: "text", text: "  displayed é\r\n" })
  assert.ok(Object.isFrozen(text))
  const binary = await files.read("shot.png")
  assert.equal(binary.kind, "binary")
  assert.equal(binary.mediaType, "image/png")
  assert.equal(binary.byteLength, 5)
  assert.equal(binary.encoding, undefined)
  assert.equal(binary.content, undefined)
  assert.ok(binary.bytes.equals(Buffer.from([0, 255, 128, 13, 10])))
  assert.equal(binary.bytes, binary.bytes, "one response does not decode the same bytes twice")
  const opaque = await files.read("archive.zip")
  assert.equal(opaque.kind, "binary")
  assert.equal(opaque.bytes, undefined, "an opaque native binary string is not assumed to be encoded bytes")
  assert.equal((await files.read("with-null")).kind, "binary")
})

test("a binary view cannot change when the SDK payload changes after the read", async () => {
  const original = { type: "binary", encoding: "base64", content: "AQIDBA==", mimeType: "image/png" }
  const view = await filesOf({ file: { read: async () => ({ data: original }) } }).read("image.png")
  original.content = "changed later"
  original.mimeType = "another/type"
  assert.equal(view.mediaType, "image/png")
  assert.ok(view.bytes.equals(Buffer.from([1, 2, 3, 4])))
})

test("readText returns only display text and refuses a binary result", async () => {
  const files = filesOf({ file: { read: async ({ path }) => ({ data: path === "text" ? { type: "text", content: "" } : { type: "binary", content: "" } }) } })
  assert.equal(await files.readText("text"), "")
  await assert.rejects(files.readText("binary"), (error) => error instanceof EngineError && error.code === "not_text" && error.operation === "file.readText")
})

test("search has an owned directory option, copies its result, and keeps request scope", async () => {
  const calls = []
  const matches = ["notes.txt", "src/"]
  const files = filesOf({ find: { files(parameters, options) { calls.push({ parameters, options }); return Promise.resolve({ data: matches }) } } })
  const controller = new AbortController()
  const result = await files.search("notes", { directory: "/owned", signal: controller.signal, directories: false, limit: 20 })
  assert.deepEqual(calls[0], { parameters: { query: "notes", dirs: "false", limit: 20, directory: "/owned" }, options: { signal: controller.signal } })
  assert.deepEqual(result, matches)
  assert.ok(Object.isFrozen(result))
  matches[0] = "different"
  assert.equal(result[0], "notes.txt")
  await files.search("all")
  assert.deepEqual(calls[1], { parameters: { query: "all", dirs: "true", limit: 200 }, options: undefined })
})

test("file requests normalize fields, thrown and unsupported-HTML errors without exposing their words", async () => {
  for (const [run, code, status] of [
    [() => ({ response: { status: 404 }, error: { data: { message: "SDK missing details" } } }), "not_found", 404],
    [() => { throw Object.assign(new Error("SDK missing details"), { cause: { status: 404 } }) }, "not_found", 404],
    [() => ({ response: { status: 503 }, error: { message: "SDK unavailable" } }), "request_failed", 503],
    [() => { throw new Error("Request is not supported by this version of OpenCode Server (text/html)") }, "request_failed", undefined],
  ]) {
    const files = filesOf({ file: { read: run } })
    await assert.rejects(files.read("notes.txt"), (error) => {
      assert.ok(error instanceof EngineError)
      assert.equal(error.code, code)
      assert.equal(error.status, status)
      assert.equal(error.operation, "file.read")
      assert.doesNotMatch(error.message, /SDK|OpenCode|text\/html/)
      assert.ok(error.cause)
      return true
    })
  }
})

test("invalid requests and absent capabilities start no SDK operation", async () => {
  const calls = []
  const files = filesOf({ file: { read: (...args) => calls.push(args), list: (...args) => calls.push(args) }, find: { files: (...args) => calls.push(args) } })
  for (const request of [() => files.read(""), () => files.list(null), () => files.list(false), () => files.read("file", { directory: null }),
    () => files.search("x", { directory: null }), () => files.search(7), () => files.search("x", { directories: "true" }), () => files.search("x", { limit: 0 })])
    await assert.rejects(request(), (error) => error instanceof EngineError && error.code === "invalid_input")
  assert.equal(calls.length, 0)
  for (const request of [() => filesOf({}).read("file"), () => filesOf({}).list(), () => filesOf({}).search("x")])
    await assert.rejects(request(), (error) => error instanceof EngineError && error.code === "unsupported_operation")
})

test("malformed file data never reaches feature callers", async () => {
  for (const data of [undefined, null, [], { type: "unknown", content: "x" }, { type: "text", content: 7 },
    { type: "text", content: "x", encoding: "other" }, { type: "binary", content: "%%", encoding: "base64" }, { type: "binary", content: "A", encoding: "base64" }])
    await assert.rejects(filesOf({ file: { read: async () => ({ data }) } }).read("file"), (error) => error instanceof EngineError && error.code === "invalid_response")
  for (const data of [{}, [{ name: "x", path: "x", type: "socket" }], [{ name: "x", path: "x", type: "file", ignored: "yes" }]])
    await assert.rejects(filesOf({ file: { list: async () => ({ data }) } }).list(), (error) => error instanceof EngineError && error.code === "invalid_response")
  await assert.rejects(filesOf({ find: { files: async () => ({ data: [7] }) } }).search("x"), (error) => error instanceof EngineError && error.code === "invalid_response")
})

test("file reads never cache a settled result or combine independent callers", async () => {
  const calls = []
  const files = filesOf({ file: { read(parameters, options) { const pending = Promise.withResolvers(); calls.push({ parameters, options, pending }); return pending.promise } } })
  const controller = new AbortController()
  const first = files.read("notes", { signal: controller.signal }).catch((error) => error)
  const second = files.read("notes")
  assert.equal(calls.length, 2)
  controller.abort(new Error("owned cancellation"))
  calls[0].pending.resolve({ data: { type: "text", content: "late" } })
  calls[1].pending.resolve({ data: { type: "text", content: "current" } })
  assert.equal((await first).code, "aborted")
  assert.equal((await second).text, "current")
  const third = files.read("notes")
  assert.equal(calls.length, 3)
  calls[2].pending.resolve({ data: { type: "text", content: "new" } })
  assert.equal((await third).text, "new")
  await assert.rejects(files.read("notes", { signal: controller.signal }), (error) => error instanceof EngineError && error.code === "aborted")
  assert.equal(calls.length, 3, "a pre-cancelled read is not dispatched")
})
