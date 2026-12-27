import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fontCoverage, readFontFaces, readFontNames } from "../src/font-cmap.js"
import { fontTier } from "../src/ui/glyph-tiers.js"
import { fontCollection, fontFile } from "./fixtures/font-files.js"
import { removeLast } from "./fixtures/remove-last.js"

async function folder(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-cmap-"))
  removeLast(t, directory)
  return directory
}

test("a format 4 cmap maps its delta segments and its glyph array, without the missing-glyph holes", async (t) => {
  const file = path.join(await folder(t), "test.ttf")
  await writeFile(file, fontFile({ names: { family: "Test Mono", full: "Test Mono Regular", postscript: "TestMono-Regular" },
    ranges: [[0x20, 0x7e], [0x2500, 0x257f]], sparse: [0x2580, 0x2584, 0x2588], holes: [0x2584] }))
  const [face] = await readFontFaces(file)
  assert.deepEqual(face.names, { family: "Test Mono", full: "Test Mono Regular", postscript: "TestMono-Regular" })
  assert.deepEqual(face.coverage.ranges, [[0x20, 0x7e], [0x2500, 0x2580], [0x2588, 0x2588]])
  assert.equal(face.coverage.has("─"), true)
  assert.equal(face.coverage.has("▀"), true)
  assert.equal(face.coverage.has("▄"), false, "a code mapped to glyph 0 draws the missing-glyph box")
  assert.equal(face.coverage.has("▂"), false, "between the glyph array's codes")
  assert.equal(face.coverage.has(0xffff), false, "the closing segment is not a character")
})

test("a format 12 subtable is preferred and reaches past the BMP; a group starting at glyph 0 skips its first code", async (t) => {
  const file = path.join(await folder(t), "wide.ttf")
  await writeFile(file, fontFile({ names: { family: "Wide" }, ranges: [[0x20, 0x7e]], wide: [[0x20, 0x7e, 1], [0x1f600, 0x1f602, 0], [0x2800, 0x28ff, 300]] }))
  const [face] = await readFontFaces(file)
  assert.deepEqual(face.coverage.ranges, [[0x20, 0x7e], [0x2800, 0x28ff], [0x1f601, 0x1f602]])
  assert.equal(face.coverage.has("⣿"), true)
  assert.equal(face.coverage.has(0x1f600), false)
  assert.equal(face.coverage.has(0x1f602), true)
})

test("a collection's faces each keep their names and characters; a name picks its face", async (t) => {
  const file = path.join(await folder(t), "pair.ttc")
  await writeFile(file, fontCollection([{ names: { family: "Pair", full: "Pair Regular", postscript: "Pair-Regular" }, ranges: [[0x41, 0x42]] },
    { names: { family: "Pair", full: "Pair Bold", postscript: "Pair-Bold" }, ranges: [[0x43, 0x44]] }]))
  const faces = await readFontFaces(file)
  assert.deepEqual(faces.map((face) => face.names.postscript), ["Pair-Regular", "Pair-Bold"])
  assert.deepEqual(faces.map((face) => face.coverage.ranges), [[[0x41, 0x42]], [[0x43, 0x44]]])
  assert.equal((await fontCoverage(file, "pair bold")).names.full, "Pair Bold", "names match without case or spaces")
  assert.equal((await fontCoverage(file, "Unknown")).names.postscript, "Pair-Regular", "an unknown name falls back to the first face")
  assert.deepEqual((await readFontNames(file)).map((face) => Object.keys(face)), [["names"], ["names"]], "a name scan reads no cmap")
})

test("faces are cached per file until its size or time changes; broken files give no faces and never throw", async (t) => {
  const directory = await folder(t)
  const file = path.join(directory, "cached.ttf")
  await writeFile(file, fontFile({ names: { family: "One" }, ranges: [[0x41, 0x41]] }))
  const first = await readFontFaces(file)
  assert.equal(await readFontFaces(file), first, "the same faces while the file is unchanged")
  await writeFile(file, fontFile({ names: { family: "Two" }, ranges: [[0x42, 0x42]] }))
  await utimes(file, new Date(), new Date(Date.now() + 5000))
  assert.equal((await readFontFaces(file))[0].names.family, "Two")
  const garbage = path.join(directory, "garbage.ttf")
  await writeFile(garbage, Buffer.from("not a font at all, just text"))
  assert.deepEqual(await readFontFaces(garbage), [])
  const truncated = path.join(directory, "truncated.ttf")
  await writeFile(truncated, fontFile({ names: { family: "Cut" }, ranges: [[0x41, 0x5a]] }).subarray(0, 40))
  assert.deepEqual(await readFontFaces(truncated), [])
  assert.deepEqual(await readFontFaces(path.join(directory, "missing.ttf")), [])
  assert.deepEqual(await readFontFaces(directory), [], "a folder is not a font")
})

// Where a fixture's subtable starts: the cmap is its first table, the format 4 subtable the
// cmap's first and a format 12 one its second.
const subtableAt = (file, index) => {
  const cmap = file.readUInt32BE(20)
  return cmap + file.readUInt32BE(cmap + 8 + index * 8)
}

test("a malformed cmap leaves the face's coverage unknown, before any segment is walked", async (t) => {
  const directory = await folder(t)
  const read = async (name, bytes) => {
    await writeFile(path.join(directory, name), bytes)
    return readFontFaces(path.join(directory, name))
  }
  // 512 full-BMP segments over one another would be 33 million codes to walk.
  const [overlapping] = await read("overlapping.ttf", fontFile({ names: { family: "Overlap" }, ranges: Array.from({ length: 512 }, () => [0x20, 0xfffe]) }))
  assert.deepEqual([overlapping.names.family, overlapping.coverage], ["Overlap", undefined], "the face keeps its names; its coverage is unknown")
  const short = fontFile({ ranges: [[0x20, 0xfffe]] })
  short.writeUInt16BE(16, subtableAt(short, 0) + 2)
  assert.equal((await read("short.ttf", short))[0].coverage, undefined, "a declared length of 16 does not hold one segment's arrays")
  const unclosed = fontFile({ ranges: [[0x41, 0x5a]] })
  unclosed.writeUInt16BE(0xfffe, subtableAt(unclosed, 0) + 14 + 2)
  assert.equal((await read("unclosed.ttf", unclosed))[0].coverage, undefined, "the last segment must close at U+FFFF")
  const wide = fontFile({ ranges: [[0x20, 0x7e]], wide: [[0x20, 0x7e, 1], [0x2800, 0x28ff, 300]] })
  wide.writeUInt32BE(16, subtableAt(wide, 1) + 4)
  assert.equal((await read("wide.ttf", wide))[0].coverage, undefined, "a format 12 length must hold its groups")
  assert.deepEqual(await read("truncated.ttf", fontFile({ ranges: [[0x20, 0xfffe]] }).subarray(0, 40)), [], "a truncated file still gives no faces")
})

test("a format 4 glyph array past the subtable's declared length maps nothing", async (t) => {
  const file = path.join(await folder(t), "cut.ttf")
  // Three segments (the range, the glyph array's, U+FFFF): the declared length ends where the glyph ids begin.
  const bytes = fontFile({ ranges: [[0x41, 0x5a]], sparse: [0x2580, 0x2588] })
  bytes.writeUInt16BE(16 + 3 * 8, subtableAt(bytes, 0) + 2)
  await writeFile(file, bytes)
  assert.deepEqual((await readFontFaces(file))[0].coverage.ranges, [[0x41, 0x5a]])
})

// The fonts macOS ships, read where they are; a machine without one skips it.
const ANDALE = "/System/Library/Fonts/Supplemental/Andale Mono.ttf"
const MENLO = "/System/Library/Fonts/Menlo.ttc"

test("Andale Mono has WGL4's half blocks but no eighths, quadrants, rounded or heavy lines: basic", { skip: !existsSync(ANDALE) && "Andale Mono is not installed" }, async () => {
  const face = await fontCoverage(ANDALE, "AndaleMono")
  assert.equal(face.names.family, "Andale Mono")
  assert.equal(face.coverage.has("▄"), true, "U+2584 is in Andale Mono, with the other WGL4 blocks")
  for (const glyph of ["▁", "▖", "╭", "━", "⠋", "◆"]) assert.equal(face.coverage.has(glyph), false, `Andale Mono lacks ${glyph}`)
  assert.equal(fontTier(face.coverage.has), "basic")
})

test("Menlo covers blocks, quadrants, every box line and the shapes, but not braille: full", { skip: !existsSync(MENLO) && "Menlo is not installed" }, async () => {
  const face = await fontCoverage(MENLO, "Menlo-Regular")
  assert.equal(face.names.postscript, "Menlo-Regular")
  for (const glyph of ["▁", "▄", "▖", "╭", "━", "◆", "◉"]) assert.equal(face.coverage.has(glyph), true, `Menlo has ${glyph}`)
  assert.equal(face.coverage.has("⠋"), false)
  assert.equal(fontTier(face.coverage.has), "full")
})
