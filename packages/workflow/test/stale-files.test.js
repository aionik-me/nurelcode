import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { cacheLayoutStore } from "../src/cache-layout-store.js"
import { reasoningCutoffs } from "../src/generation-runtime.js"
import { applyLesson, lessonSnapshots } from "../src/lessons.js"
import { STALE_MS, evictStale } from "../src/stale-files.js"

async function workspace(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-stale-files-")))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await mkdir(path.join(directory, ".nurel"))
  return directory
}

const hashed = (id) => `${createHash("sha256").update(id).digest("hex")}.json`
// A file last used `age` milliseconds ago.
const aged = async (file, age, text = "{}") => {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, text, { mode: 0o600 })
  const then = new Date(Date.now() - age)
  await utimes(file, then, then)
}
// Eviction runs in the background of whatever opened the folder.
const gone = async (file) => {
  for (let tries = 0; tries < 200 && existsSync(file); tries++) await setTimeout(10)
  return !existsSync(file)
}

test("files nothing used for sixty days go, with temporary leftovers; recent ones and the ones kept stay", async (t) => {
  const folder = path.join(await workspace(t), ".nurel", "cuts")
  await aged(path.join(folder, "old.json"), STALE_MS + 60000)
  await aged(path.join(folder, "old.tmp"), STALE_MS + 60000)
  await aged(path.join(folder, "rollout.json"), STALE_MS * 3)
  await aged(path.join(folder, "notes.txt"), STALE_MS * 3)
  await aged(path.join(folder, "recent.json"), STALE_MS - 60000)
  await evictStale(folder, { keep: ["rollout.json"] })
  assert.deepEqual(["old.json", "old.tmp", "rollout.json", "notes.txt", "recent.json"].map((name) => existsSync(path.join(folder, name))), [false, false, true, true, true])
  await evictStale(path.join(folder, "missing"))
})

test("a corrupt lesson snapshot is frozen anew once instead of failing every request, and old snapshots go while used ones stay", async (t) => {
  const directory = await workspace(t)
  await applyLesson(directory, { text: "Run the tests before a commit." })
  const folder = path.join(directory, ".nurel", "lesson-snapshots")
  await aged(path.join(folder, hashed("ses_broken")), 0, "{ cut short")
  const text = await lessonSnapshots(directory).take("ses_broken")
  assert.match(text, /Run the tests before a commit\./)
  assert.deepEqual(JSON.parse(await readFile(path.join(folder, hashed("ses_broken")), "utf8")), { version: 1, text })
  await applyLesson(directory, { text: "A later lesson." })
  assert.equal(await lessonSnapshots(directory).take("ses_broken"), text, "then frozen as any other")
  // A session in use keeps its snapshot however old it is: each read marks it used.
  await aged(path.join(folder, hashed("ses_used")), STALE_MS - 60000, JSON.stringify({ version: 1, text: "kept" }))
  assert.equal(await lessonSnapshots(directory).take("ses_used"), "kept")
  await setTimeout(50)
  assert.ok(Date.now() - (await stat(path.join(folder, hashed("ses_used")))).mtimeMs < 60000, "marked used")
  await aged(path.join(folder, hashed("ses_old")), STALE_MS + 60000, JSON.stringify({ version: 1, text: "old" }))
  lessonSnapshots(directory)
  assert.ok(await gone(path.join(folder, hashed("ses_old"))))
  assert.ok(existsSync(path.join(folder, hashed("ses_used"))))
})

test("reasoning and prune cutoffs of sessions nothing resumed for long go, and a read keeps a session's", async (t) => {
  const directory = await workspace(t)
  for (const name of ["reasoning-cutoffs", "prune-cutoffs"]) {
    const folder = path.join(directory, ".nurel", name)
    await aged(path.join(folder, "ses_used.json"), STALE_MS - 60000, JSON.stringify({ cutoff: "msg_7" }))
    assert.equal(await reasoningCutoffs(directory, name).read("ses_used"), "msg_7")
    await setTimeout(50)
    assert.ok(Date.now() - (await stat(path.join(folder, "ses_used.json"))).mtimeMs < 60000, "marked used")
    await aged(path.join(folder, "ses_old.json"), STALE_MS + 60000, JSON.stringify({ cutoff: "msg_1" }))
    await aged(path.join(folder, "ses_broken.json"), 0, "{")
    const cutoffs = reasoningCutoffs(directory, name)
    assert.ok(await gone(path.join(folder, "ses_old.json")), name)
    assert.ok(existsSync(path.join(folder, "ses_used.json")), name)
    assert.equal(await cutoffs.read("ses_broken"), undefined, "an unreadable cutoff is none")
  }
})

test("cache layouts of sessions nothing resumed for long go, the rollout record and used sessions' stay", async (t) => {
  const directory = await workspace(t)
  const store = await cacheLayoutStore(directory)
  await store.admit("ses_used", "block", Date.now() + 1000)
  await store.admit("ses_old", "block", Date.now() + 1000)
  const folder = path.join(directory, ".nurel", "cache-layout")
  const old = new Date(Date.now() - STALE_MS - 60000)
  for (const name of ["rollout.json", hashed("ses_old")]) await utimes(path.join(folder, name), old, old)
  const recent = new Date(Date.now() - STALE_MS + 60000)
  await utimes(path.join(folder, hashed("ses_used")), recent, recent)
  assert.equal((await store.load("ses_used")).layout, "user")
  await setTimeout(50)
  assert.ok(Date.now() - (await stat(path.join(folder, hashed("ses_used")))).mtimeMs < 60000, "marked used")
  await cacheLayoutStore(directory)
  assert.ok(await gone(path.join(folder, hashed("ses_old"))))
  assert.ok(existsSync(path.join(folder, hashed("ses_used"))))
  assert.ok(existsSync(path.join(folder, "rollout.json")))
})
