import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { summaryPrefixStore } from "../src/summary-prefix-store.js"
import { rememberImages } from "../src/compaction-cache.js"
import { removeLast } from "./fixtures/remove-last.js"

const prefix = () => ({ system: [{ role: "system", content: "Original coordinator system." }], fields: { tools: [{ type: "function", function: { name: "read", parameters: {} } }], tool_choice: "auto" } })
async function workspace(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-prefix-store-"))
  removeLast(t, directory)
  return directory
}
const filename = (directory, key) => path.join(directory, ".nurel/summary-prefixes", `${createHash("sha256").update(key).digest("hex")}.json`)

test("completed history proofs retain only bounded digests and native message identities across restart", async (t) => {
  const directory = await workspace(t)
  const store = summaryPrefixStore(directory)
  const proof = { codec: "openai-compatible:direct:1", messages: ["a".repeat(64)], fields: "b".repeat(64),
    reasoningTurn: "msg_current", prior: { user: "msg_marker", assistant: "msg_summary" } }
  await store.save("proof", { ...prefix(), historyProof: proof })
  assert.deepEqual((await summaryPrefixStore(directory).load("proof")).historyProof, proof)
  for (const change of [
    { reasoningTurn: "" }, { reasoningTurn: "x".repeat(201) }, { reasoningTurn: ["msg_current"] }, { reasoningTurn: "msg_with/slash" },
    { messages: ["Private ordinary conversation"] }, { messages: Array(4097).fill("a".repeat(64)) },
    { fields: "not a digest" }, { codec: "unknown" }, { prior: { user: "msg_same", assistant: "msg_same" } },
    { history: [{ role: "user", content: "Must never persist" }] },
  ]) {
    await store.save("proof", { ...prefix(), historyProof: { ...proof, ...change } })
    assert.equal(await store.load("proof"), undefined)
  }
})

test("measured token ratios survive restart only within the bounded schema", async (t) => {
  const directory = await workspace(t)
  const store = summaryPrefixStore(directory)
  for (const charsPerToken of [1.5, 4.01, 8]) {
    const entry = { ...prefix(), charsPerToken }
    await store.save("key", entry)
    assert.deepEqual(await summaryPrefixStore(directory).load("key"), entry)
  }
  for (const charsPerToken of [0, 1.49, 8.01, "4", NaN, Infinity, null]) {
    await store.save("key", { ...prefix(), charsPerToken })
    assert.equal(await store.load("key"), undefined)
  }
})

test("image input measurements persist only bounded counts and a fingerprint", async (t) => {
  const directory = await workspace(t)
  const store = summaryPrefixStore(directory)
  const budget = { images: "a".repeat(64), textChars: 12345, tokens: 4000 }
  await store.save("image-key", { ...prefix(), imageBudget: budget })
  assert.deepEqual((await summaryPrefixStore(directory).load("image-key")).imageBudget, budget)
  for (const imageBudget of [null, {}, { ...budget, images: [budget.images] }, { ...budget, images: "url" }, { ...budget, tokens: 0 },
    { ...budget, tokens: 1.1 }, { ...budget, tokens: "4000" }, { ...budget, textChars: -1 }, { ...budget, textChars: Infinity },
    { ...budget, url: "data:image/png;base64,private" }]) {
    await store.save("image-key", { ...prefix(), imageBudget })
    assert.equal(await store.load("image-key"), undefined)
  }
})

test("image prefix records contain only positions, hashes and native identities; raw media and ordinary history are refused", async (t) => {
  const directory = await workspace(t)
  const store = summaryPrefixStore(directory)
  const url = "data:image/png;base64,PRIVATE_IMAGE_DATA"
  const imagePrefix = rememberImages({ messages: [{ role: "user", content: [{ type: "text", text: "PRIVATE_USER_TASK" }, { type: "image_url", image_url: { url } }] }] },
    [{ key: "msg_native:prt_native:0", url, mime: "image/png" }])
  await store.save("images", { ...prefix(), imagePrefix })
  assert.deepEqual((await store.load("images")).imagePrefix, imagePrefix)
  assert.doesNotMatch(await readFile(filename(directory, "images"), "utf8"), /PRIVATE_IMAGE_DATA|PRIVATE_USER_TASK|data:image/)
  for (const change of [
    (value) => { value.count = 0 }, (value) => { value.hash = "invalid" }, (value) => { value.history = "private" },
    (value) => { value.parts[0].message = 1 }, (value) => { value.parts[0].index = -1 },
    (value) => { value.parts[0].image.image_url.url = url }, (value) => { value.parts[0].urlHash = "invalid" },
    (value) => { value.parts[0].image.image_url.detail = "unknown" },
    (value) => { value.known = [] }, (value) => { value.known = [value.parts[0].source, value.parts[0].source] },
    (value) => { value.known = [123] },
  ]) {
    const invalid = structuredClone(imagePrefix)
    change(invalid)
    await store.save("images", { ...prefix(), imagePrefix: invalid })
    assert.equal(await store.load("images"), undefined)
  }
  const textBoundary = rememberImages({ messages: [{ role: "user", content: "A text-only native turn" }] }, [])
  await store.save("text-boundary", { ...prefix(), imagePrefix: textBoundary })
  assert.deepEqual((await store.load("text-boundary")).imagePrefix, textBoundary)
})

test("prefix metadata survives a fresh store in a private atomic file without the identity's URL credentials", async (t) => {
  const directory = await workspace(t)
  const key = JSON.stringify(["http://user:SECRET@fixture.invalid/v1/chat/completions", "model", 0, "ses_one"])
  const entry = prefix()
  await summaryPrefixStore(directory).save(key, entry)
  assert.deepEqual(await summaryPrefixStore(directory).load(key), entry)
  const file = filename(directory, key)
  assert.doesNotMatch(await readFile(file, "utf8"), /SECRET|fixture\.invalid|ses_one/)
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o077, 0)
  assert.deepEqual(await readdir(path.dirname(file)), [path.basename(file)], "no temporary write is left behind")
})

test("a prefix is bound to its workspace and exact server/model/slot/session identity", async (t) => {
  const directory = await workspace(t)
  const key = JSON.stringify(["http://fixture.invalid/v1/chat/completions", "model", 0, "ses_one"])
  const store = summaryPrefixStore(directory)
  await store.save(key, prefix())
  for (const other of [
    ["http://other.invalid/v1/chat/completions", "model", 0, "ses_one"],
    ["http://fixture.invalid/other/chat/completions", "model", 0, "ses_one"],
    ["http://fixture.invalid/v1/chat/completions", "other-model", 0, "ses_one"],
    ["http://fixture.invalid/v1/chat/completions", "model", 1, "ses_one"],
    ["http://fixture.invalid/v1/chat/completions", "model", 0, "ses_two"],
  ]) assert.equal(await store.load(JSON.stringify(other)), undefined)
  assert.equal(await summaryPrefixStore(path.join(directory, "another-workspace")).load(key), undefined)
})

test("the first prefix writer ignores private .nurel state in a fresh project", async (t) => {
  const directory = await workspace(t)
  await summaryPrefixStore(directory).save("key", prefix())
  assert.equal(await readFile(path.join(directory, ".nurel/.gitignore"), "utf8"), "*\n")
  assert.deepEqual(await summaryPrefixStore(directory).load("key"), prefix())
})

test("prefix writes preserve an existing .nurel ignore policy", async (t) => {
  const directory = await workspace(t)
  await mkdir(path.join(directory, ".nurel"))
  await writeFile(path.join(directory, ".nurel/.gitignore"), "*\n!.gitignore\n")
  await summaryPrefixStore(directory).save("key", prefix())
  assert.equal(await readFile(path.join(directory, ".nurel/.gitignore"), "utf8"), "*\n!.gitignore\n")
})

test("invalid, oversized, public or identity-mismatched records fall back without throwing", async (t) => {
  const directory = await workspace(t)
  const key = "session-key"
  const file = filename(directory, key)
  const store = summaryPrefixStore(directory)
  await store.save(key, prefix())
  const record = JSON.parse(await readFile(file, "utf8"))
  for (const text of ["not json", " ".repeat(2 * 1024 * 1024), JSON.stringify({ ...record, version: 99 }),
    JSON.stringify({ ...record, keyHash: "0".repeat(64) }),
    JSON.stringify({ ...record, entry: { ...prefix(), fields: { ...prefix().fields, messages: [{ role: "user", content: "Must never persist" }] } } }),
    JSON.stringify({ ...record, entry: { ...prefix(), system: [{ role: "user", content: "Not a system prefix" }] } }),
  ]) {
    await writeFile(file, text)
    assert.equal(await store.load(key), undefined)
  }
  await writeFile(file, JSON.stringify(record))
  if (process.platform !== "win32") {
    await chmod(file, 0o644)
    assert.equal(await store.load(key), undefined)
  }
})

test("missing, blocked or symlinked cache folders lose only the cache optimization", async (t) => {
  const directory = await workspace(t)
  assert.equal(await summaryPrefixStore(directory).load("missing"), undefined)
  await writeFile(path.join(directory, ".nurel"), "blocked")
  await summaryPrefixStore(directory).save("key", prefix())
  assert.equal(await summaryPrefixStore(directory).load("key"), undefined)
  assert.equal(await readFile(path.join(directory, ".nurel"), "utf8"), "blocked")
  await rm(path.join(directory, ".nurel"))
  await mkdir(path.join(directory, ".nurel"))
  const target = path.join(directory, "outside-cache")
  await mkdir(target)
  await symlink(target, path.join(directory, ".nurel/summary-prefixes"), "dir")
  await summaryPrefixStore(directory).save("key", prefix())
  assert.deepEqual(await readdir(target), [])
  const protectedFile = path.join(target, path.basename(filename(directory, "key")))
  await writeFile(protectedFile, "Do not remove through a symlinked folder.")
  await summaryPrefixStore(directory).save("key", undefined)
  assert.equal(await readFile(protectedFile, "utf8"), "Do not remove through a symlinked folder.")
  assert.equal(await summaryPrefixStore(undefined).load("key"), undefined)
  await summaryPrefixStore(undefined).save("key", prefix())
})

test("the cache retains at most 64 private prefix records, preserving the latest saved identity", async (t) => {
  const directory = await workspace(t)
  const store = summaryPrefixStore(directory)
  for (let index = 0; index < 70; index++) await store.save(`session-${index}`, prefix())
  const files = await readdir(path.join(directory, ".nurel/summary-prefixes"))
  assert.equal(files.length, 64)
  assert.deepEqual(await summaryPrefixStore(directory).load("session-69"), prefix())
})

test("oversized prefixes and extra history fields are never persisted", async (t) => {
  const directory = await workspace(t)
  const store = summaryPrefixStore(directory)
  await store.save("oversized", { ...prefix(), system: [{ role: "system", content: "x".repeat(2 * 1024 * 1024) }] })
  await store.save("history", { ...prefix(), history: [{ role: "user", content: "Private conversation" }] })
  await assert.rejects(stat(path.join(directory, ".nurel/summary-prefixes")), { code: "ENOENT" })
})

test("an ineligible replacement invalidates an older prefix instead of restoring stale settings", async (t) => {
  const directory = await workspace(t)
  const store = summaryPrefixStore(directory)
  for (const replacement of [undefined, { ...prefix(), history: [] }, { ...prefix(), system: [{ role: "system", content: "x".repeat(2 * 1024 * 1024) }] }]) {
    await store.save("key", prefix())
    assert.ok(await store.load("key"))
    await store.save("key", replacement)
    assert.equal(await summaryPrefixStore(directory).load("key"), undefined)
  }
})

test("a tool-free normal request replaces the earlier tool definitions exactly", async (t) => {
  const directory = await workspace(t)
  const store = summaryPrefixStore(directory)
  await store.save("key", prefix())
  const toolFree = { system: [{ role: "system", content: "Final write-up system." }], fields: { tool_choice: "none" } }
  await store.save("key", toolFree)
  assert.deepEqual(await summaryPrefixStore(directory).load("key"), toolFree)
})
