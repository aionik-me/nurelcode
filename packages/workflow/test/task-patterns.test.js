import { test } from "node:test"
import assert from "node:assert/strict"
import { matchesTaskPath, matchesTaskPattern } from "../src/team-worktree.js"

test("task wildcards keep literal punctuation, slash normalization and multiline matching", () => {
  for (const example of [
    ["src/api/account.js", "src/*.js", true],
    ["src/api/account.ts", "src/*.js", false],
    ["src\\api\\account.js", "src\\*.js", true],
    ["src/a.js", "src/?.js", true],
    ["src/ab.js", "src/?.js", false],
    ["src/a.js", "src/**/*.js", false],
    ["src/api/a.js", "src/**/*.js", true],
    ["part[1].glb", "part[1].glb", true],
    ["part1.glb", "part[1].glb", false],
    ["a+b.(c)^${d}|", "a+b.(c)^${d}|", true],
    ["a+b.(c)^${d}|x", "a+b.(c)^${d}|", false],
    ["line1\nline2", "line1*line2", true],
    ["\ud83d\ude03", "?", false],
    ["\ud83d\ude03", "??", true],
    ["", "*", true],
    ["", "", true],
  ]) assert.equal(matchesTaskPattern(example[0], example[1]), example[2], JSON.stringify(example))
})

test("a command's trailing argument wildcard accepts the bare command and keeps other prefixes separate", () => {
  for (const example of [
    ["git", "git *", true],
    ["git status", "git *", true],
    ["git\nstatus", "git *", false],
    ["git status\n", "git *", true],
    ["github", "git *", false],
    ["git; echo next", "git *", false],
    ["npm test", "npm test *", true],
    ["npm tests", "npm test *", false],
  ]) assert.equal(matchesTaskPattern(example[0], example[1]), example[2], JSON.stringify(example))
})

test("path folders grant descendants while sibling prefixes and command patterns keep their own rules", () => {
  for (const example of [
    ["src/ui/Button.jsx", "src/ui", true],
    ["src/ui/deep/Button.jsx", "./src/ui/", true],
    ["src\\ui\\Button.jsx", "src\\ui", true],
    ["src/ui-old/Button.jsx", "src/ui", false],
    ["src/other/Button.jsx", "src/ui", false],
    ["src/ui", "src/ui", true],
    ["src/ui.js", "src/ui", false],
  ]) assert.equal(matchesTaskPath(example[0], example[1]), example[2], JSON.stringify(example))
  assert.equal(matchesTaskPattern("src/ui/Button.jsx", "src/ui"), false)
})

test("a file's Godot .uid and .import sidecars go with it, and nothing else widens", () => {
  for (const example of [
    ["scripts/player.gd.uid", "scripts/player.gd", true],
    ["scripts/player.gd.uid", "scripts/*.gd", true],
    ["art/hero.png.import", "art/*.png", true],
    ["models/plane.glb.import", "models/plane.glb", true],
    ["scripts\\player.gd.uid", "scripts\\player.gd", true],
    ["scripts/enemy.gd.uid", "scripts/player.gd", false],
    ["art/hero.png.import", "art/*.jpg", false],
    ["scripts/player.gd.uid.import", "scripts/player.gd", false],
    ["scripts/player.gd.bak", "scripts/player.gd", false],
    ["scripts/player.gd.UID", "scripts/player.gd", false],
    ["src/ui.uid", "src/ui", false],
    ["scripts/.uid", "scripts/*", true],
    ["scripts/.uid", "scripts/*.gd", false],
  ]) assert.equal(matchesTaskPath(example[0], example[1]), example[2], JSON.stringify(example))
  assert.equal(matchesTaskPattern("scripts/player.gd.uid", "scripts/player.gd"), false, "command patterns keep their own rule")
})

test("alternating matches remain independent through more patterns than the shared cache retains", () => {
  for (let index = 0; index < 512; index++) {
    assert.equal(matchesTaskPattern("git status", "git *"), true)
    assert.equal(matchesTaskPattern("github", "git *"), false)
    assert.equal(matchesTaskPattern(`scope/${index}/ok`, `scope/${index}/*`), true)
    assert.equal(matchesTaskPattern(`other/${index}/ok`, `scope/${index}/*`), false)
  }
  assert.equal(matchesTaskPath("src/api/account.js", "src/*"), true)
  assert.equal(matchesTaskPath("outside/account.js", "src/*"), false)
})

test("long patterns still match and non-string pattern sources are never retained", () => {
  const prefix = "x".repeat(1024)
  assert.equal(matchesTaskPattern(prefix, `${prefix}*`), true)
  assert.equal(matchesTaskPattern(prefix.slice(1), `${prefix}*`), false)
  assert.equal(matchesTaskPattern(`${prefix}tail`, `${prefix}*`), true)
  let current = "first"
  const pattern = { length: 1, replaceAll: (...args) => current.replaceAll(...args) }
  assert.equal(matchesTaskPattern("first", pattern), true)
  current = "second"
  assert.equal(matchesTaskPattern("first", pattern), false)
  assert.equal(matchesTaskPattern("second", pattern), true)
  assert.throws(() => matchesTaskPattern("value", undefined), TypeError)
  assert.throws(() => matchesTaskPattern(undefined, "*"), TypeError)
})
