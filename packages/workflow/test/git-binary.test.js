import { test } from "node:test"
import assert from "node:assert/strict"
import { gitBinary } from "../src/git-binary.js"
import { removeLast } from "./fixtures/remove-last.js"

test("NurelCode's own git is NUREL_GIT when set, read on each call, else Apple's git on macOS with the developer tools", () => {
  const prior = process.env.NUREL_GIT
  try {
    process.env.NUREL_GIT = "/opt/custom/git"
    assert.equal(gitBinary(), "/opt/custom/git")
    delete process.env.NUREL_GIT
    const fallback = gitBinary()
    assert.ok(process.platform === "darwin" ? ["/usr/bin/git", "git"].includes(fallback) : fallback === "git", fallback)
  } finally {
    if (prior === undefined) delete process.env.NUREL_GIT
    else process.env.NUREL_GIT = prior
  }
})

test("NUREL_GIT_PROFILE records each start's arguments and still runs the chosen git; the runtime's PATH gets the chosen git", async (t) => {
  const { execFile } = await import("node:child_process")
  const { mkdtemp, readFile, readlink, rm } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const { promisify } = await import("node:util")
  const path = (await import("node:path")).default
  const { gitPathFolder } = await import("../src/git-binary.js")
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-git-profile-"))
  removeLast(t, folder)
  const chosen = gitBinary()
  const prior = process.env.NUREL_GIT_PROFILE
  t.after(() => prior === undefined ? delete process.env.NUREL_GIT_PROFILE : process.env.NUREL_GIT_PROFILE = prior)
  process.env.NUREL_GIT_PROFILE = path.join(folder, "git.log")
  const profiled = gitBinary()
  assert.notEqual(profiled, chosen)
  const run = promisify(execFile)
  assert.match((await run(profiled, ["--version"])).stdout, /^git version /)
  assert.equal((await run(profiled, ["-c", "nurel.probe=it's a \"value\"", "config", "nurel.probe"])).stdout, "it's a \"value\"\n")
  const records = (await readFile(path.join(folder, "git.log"), "utf8")).split("\x1e\n").filter(Boolean).map((record) => record.split("\x1f").slice(0, -1))
  assert.deepEqual(records, [["--version"], ["-c", "nurel.probe=it's a \"value\"", "config", "nurel.probe"]])
  if (chosen === "git") return
  const bin = await gitPathFolder(path.join(folder, "bin"))
  assert.equal(await readlink(path.join(bin, "git")), chosen, "agents' git is not profiled")
})
