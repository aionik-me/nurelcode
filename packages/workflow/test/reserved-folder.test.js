import { test } from "node:test"
import assert from "node:assert/strict"
import { reservedName } from "../src/reserved-folder.js"
import { classifyCommand } from "../src/production-risk.js"

// Three guards lowercased the name and five compared it exactly, so on macOS an output named .GIT/x
// landed inside .git.
test("a reserved folder is named in any case and Unicode form", () => {
  for (const name of [".git", ".GIT", ".Git", ".nurel", ".NUREL", ".Nurel"]) assert.equal(reservedName(name), true, name)
  for (const name of ["git", ".github", ".nurelcode", "", ".."]) assert.equal(reservedName(name), false, name)
  assert.equal(reservedName(".DS_Store", [".ds_store"]), true)
  assert.equal(reservedName("Café", ["café"]), true, "a decomposed name is the same folder")
  assert.equal(reservedName(".nurel", [".git"]), false)
})

test("deleting .GIT or .NUREL/team is as critical as deleting .git or .nurel/team", () => {
  const scope = { cwd: "/work/app", workspace: "/work/app", home: "/home/me" }
  for (const command of ["rm -rf .git", "rm -rf .GIT", "rm -rf .nurel", "rm -rf .NUREL", "rm -rf .Nurel/Team"])
    assert.equal(classifyCommand(command, scope).level, "production", command)
})
