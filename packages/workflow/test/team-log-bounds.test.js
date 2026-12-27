import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile, appendFile, rename, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { createTeamLogReader } from "../src/team-log.js"
import { removeLast } from "./fixtures/remove-last.js"

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-log-bounds-"))
  removeLast(t, directory)
  await mkdir(path.join(directory, "log"))
  return { directory, file: path.join(directory, "log/2026-10-14.jsonl") }
}

const line = (body) => `${JSON.stringify({ at: "2026-10-14T00:00:00Z", type: "message", body })}\n`

test("row budgets carry unread rows forward and source offsets count UTF-8 bytes", async (t) => {
  const { directory, file } = await fixture(t)
  const lines = ["中文", "same", "same", "four", "five"].map(line)
  await writeFile(file, lines.join(""))
  const reader = createTeamLogReader(directory, { maxRows: 2 })
  const batches = [await reader.read(), await reader.read(), await reader.read()]
  assert.deepEqual(batches.map(batch => batch.length), [2, 2, 1])
  const entries = batches.flat()
  assert.deepEqual(entries.map(entry => entry.body), ["中文", "same", "same", "four", "five"])
  assert.equal(new Set(entries.map(entry => entry.source)).size, 5)
  assert.ok(entries[1].source.endsWith(`:${Buffer.byteLength(lines[0])}`))
  assert.deepEqual(await reader.read(), [])
})

test("byte budgets preserve partial UTF-8 lines and never lose later entries", async (t) => {
  const { directory, file } = await fixture(t)
  await writeFile(file, line("👩‍💻中文") + "{broken\n" + line("last"))
  const reader = createTeamLogReader(directory, { maxBytes: 7 })
  const entries = []
  for (let i = 0; i < 60; i++) entries.push(...await reader.read())
  assert.deepEqual(entries.map(entry => entry.body), ["👩‍💻中文", "last"])
  assert.deepEqual(await reader.read(), [])
})

test("tail starts at a full line, including a line exactly at the boundary", async (t) => {
  const { directory, file } = await fixture(t)
  const tail = line("retained") + line("last")
  await writeFile(file, line("old") + tail)
  assert.deepEqual((await createTeamLogReader(directory, { tailBytes: Buffer.byteLength(tail) }).read()).map(entry => entry.body), ["retained", "last"])
  assert.deepEqual((await createTeamLogReader(directory, { tailBytes: Buffer.byteLength(tail) - 2 }).read()).map(entry => entry.body), ["last"])
  const live = createTeamLogReader(directory, { tailBytes: 0 })
  assert.deepEqual(await live.read(), [])
  await appendFile(file, line("new"))
  assert.deepEqual((await live.read()).map(entry => entry.body), ["new"])
})

test("replacement, observed truncation and prune/recreate never reuse a source", async (t) => {
  const { directory, file } = await fixture(t)
  const reader = createTeamLogReader(directory, { maxRows: 2 })
  const sources = []
  await writeFile(file, line("same"))
  sources.push((await reader.read())[0].source)
  await writeFile(`${file}.replacement`, line("same"))
  await rename(`${file}.replacement`, file)
  sources.push((await reader.read())[0].source)
  await writeFile(file, "")
  assert.deepEqual(await reader.read(), [])
  await appendFile(file, line("same"))
  sources.push((await reader.read())[0].source)
  await rm(file)
  assert.deepEqual(await reader.read(), [])
  await writeFile(file, line("same"))
  sources.push((await reader.read())[0].source)
  assert.equal(new Set(sources).size, 4)
  assert.ok(sources.every(source => source.endsWith(":0")))
})

test("bounded readers skip oversized lines across reads and keep the following line", async (t) => {
  const { directory, file } = await fixture(t)
  const huge = line("x".repeat(70_000))
  await writeFile(file, huge.slice(0, -1))
  const reader = createTeamLogReader(directory, { maxBytes: 32_768 })
  for (let i = 0; i < 4; i++) assert.deepEqual(await reader.read(), [])
  assert.equal(reader.oversized, 1)
  await appendFile(file, "\n" + line("after"))
  const entries = await reader.read()
  assert.deepEqual(entries.map(entry => entry.body), ["after"])
  assert.ok(entries[0].source.endsWith(`:${Buffer.byteLength(huge)}`))
  assert.equal(reader.oversized, 1)
  assert.equal((await createTeamLogReader(directory).read())[0].body.length, 70_000, "legacy CLI reads remain unlimited")
})

test("invalid budgets are rejected and incomplete ordinary lines resume once", async (t) => {
  const { directory, file } = await fixture(t)
  for (const options of [{ tailBytes: -1 }, { maxBytes: 0 }, { maxRows: 1.5 }])
    assert.throws(() => createTeamLogReader(directory, options), /non-negative|positive|integer/)
  const text = line("pending")
  await writeFile(file, text.slice(0, -1))
  const reader = createTeamLogReader(directory, { maxRows: 2 })
  assert.deepEqual(await reader.read(), [])
  await appendFile(file, "\n")
  assert.deepEqual((await reader.read()).map(entry => entry.body), ["pending"])
  assert.deepEqual(await reader.read(), [])
})

test("the tail bounds only the cold start; later and replaced files are read from the start", async (t) => {
  const { directory, file } = await fixture(t)
  await writeFile(file, line("old") + line("recent"))
  const reader = createTeamLogReader(directory, { tailBytes: Buffer.byteLength(line("recent")) })
  assert.deepEqual((await reader.read()).map(entry => entry.body), ["recent"])
  await writeFile(path.join(directory, "log/2026-10-15.jsonl"), line("next day 1") + line("next day 2"))
  assert.deepEqual((await reader.read()).map(entry => entry.body), ["next day 1", "next day 2"])
  await writeFile(`${file}.replacement`, line("a") + line("b"))
  await rename(`${file}.replacement`, file)
  assert.deepEqual((await reader.read()).map(entry => entry.body), ["a", "b"])
})
