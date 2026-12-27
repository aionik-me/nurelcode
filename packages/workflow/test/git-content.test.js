import { test } from "node:test"
import assert from "node:assert/strict"
import { chmod, rm, symlink, utimes, writeFile } from "node:fs/promises"
import path from "node:path"
import { differingPath } from "../src/git-content.js"
import { repository } from "./fixtures/team-repo.js"

// Expected entries for the given paths as the commit records them.
function expected(repo, commit, names) {
  return names.map((name) => {
    const [mode, , blob] = repo.git(["ls-tree", commit, "--", name]).split("\t")[0].split(" ")
    return { name, mode, blob }
  })
}

test("content proof sees what a fooled stat cache hides and ignores what it should", async (t) => {
  const repo = await repository(t)
  const head = repo.git(["rev-parse", "HEAD"])
  const entries = expected(repo, head, ["src/app.js", "README.md"])
  assert.equal(await differingPath(repo.directory, entries), undefined, "a clean checkout matches")
  repo.git(["config", "core.checkStat", "minimal"])
  repo.git(["config", "core.trustctime", "false"])
  const file = path.join(repo.directory, "src/app.js")
  const old = new Date(Date.now() - 3600000)
  await utimes(file, old, old)
  repo.git(["update-index", "--refresh"])
  await writeFile(file, "export const app = 9\n")
  await utimes(file, old, old)
  assert.equal(repo.git(["status", "--porcelain"]), "", "git is fooled under the loosened config")
  assert.equal(await differingPath(repo.directory, entries), "src/app.js")
})

test("content proof covers missing files, absent expectations, symlinks, file kinds and modes", async (t) => {
  const repo = await repository(t)
  const linked = repo.commit(repo.git(["rev-parse", "HEAD"]), { "src/link": { symlink: "app.js" } })
  repo.git(["read-tree", "-m", "-u", "HEAD", linked.commit])
  const entries = expected(repo, linked.commit, ["src/app.js", "src/link", "README.md"])
  assert.equal(await differingPath(repo.directory, entries), undefined)
  await rm(path.join(repo.directory, "README.md"))
  assert.equal(await differingPath(repo.directory, entries), "README.md", "a missing file differs")
  repo.git(["checkout", "--", "README.md"])
  await rm(path.join(repo.directory, "src/link"))
  await symlink("../README.md", path.join(repo.directory, "src/link"))
  assert.equal(await differingPath(repo.directory, entries), "src/link", "a retargeted link differs")
  await rm(path.join(repo.directory, "src/link"))
  await writeFile(path.join(repo.directory, "src/link"), "app.js")
  assert.equal(await differingPath(repo.directory, entries), "src/link", "a regular file is not a link even with the same bytes")
  await rm(path.join(repo.directory, "src/link"))
  await symlink("app.js", path.join(repo.directory, "src/link"))
  assert.equal(await differingPath(repo.directory, [{ name: "src/new.js", mode: "000000", blob: null }]), undefined, "an absent path stays absent")
  await writeFile(path.join(repo.directory, "src/new.js"), "x\n")
  assert.equal(await differingPath(repo.directory, [{ name: "src/new.js", mode: "000000", blob: null }]), "src/new.js")
  // A tracked file swapped for a link to identical bytes is not the file git tracks.
  const { copyFile } = await import("node:fs/promises")
  await copyFile(path.join(repo.directory, "README.md"), path.join(repo.directory, "copy.md"))
  await rm(path.join(repo.directory, "README.md"))
  await symlink("copy.md", path.join(repo.directory, "README.md"))
  assert.equal(await differingPath(repo.directory, entries), "README.md")
  await rm(path.join(repo.directory, "README.md"))
  repo.git(["checkout", "--", "README.md"])
  await chmod(path.join(repo.directory, "src/app.js"), 0o755)
  assert.equal(await differingPath(repo.directory, entries), undefined, "modes are compared only when asked")
  assert.equal(await differingPath(repo.directory, entries, { modes: true }), "src/app.js")
})

test("content proof compares raw bytes, so a clean filter or line-ending conversion planted in shared config cannot vouch for an edit", async (t) => {
  const repo = await repository(t)
  const { mkdir } = await import("node:fs/promises")
  const head = repo.git(["rev-parse", "HEAD"])
  const entries = expected(repo, head, ["README.md", "src/app.js"])
  // Shared Git state any worktree's process can write: info/attributes plus filter config.
  await mkdir(path.join(repo.directory, ".git", "info"), { recursive: true })
  await writeFile(path.join(repo.directory, ".git", "info", "attributes"), "README.md filter=fake\n")
  repo.git(["config", "filter.fake.clean", "printf 'fixture\\n'"])
  await writeFile(path.join(repo.directory, "README.md"), "EVIL-PAYLOAD\n")
  assert.equal(await differingPath(repo.directory, entries), "README.md")
  // Nor does a planted smudge filter: the checkout Git would write is read with every driver blanked.
  const sentinel = path.join(repo.directory, ".git", "smudged")
  repo.git(["config", "filter.fake.smudge", `touch ${sentinel}; printf 'EVIL-PAYLOAD\\n'`])
  assert.equal(await differingPath(repo.directory, entries), "README.md")
  await assert.rejects(rm(sentinel), { code: "ENOENT" }, "no filter command ran")
  await writeFile(path.join(repo.directory, "README.md"), "fixture\n")
  repo.git(["config", "core.autocrlf", "input"])
  await writeFile(path.join(repo.directory, "src/app.js"), "export const app = 2\r\n")
  assert.equal(await differingPath(repo.directory, entries), "src/app.js", "a converted file is not the bytes git tracks")
})
