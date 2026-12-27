import { test } from "node:test"
import assert from "node:assert/strict"
import { chmod, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { runGit } from "../src/team-worktree.js"
import { checkoutMatchesTree } from "../src/team-content-proof.js"
import { removeLast } from "./fixtures/remove-last.js"

test("content proof hashes raw files, links and modes, refuses converted text, and leaves the original index unchanged", async (t) => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-content-test-")))
  removeLast(t, directory)
  const git = async (args) => (await runGit(directory, args)).toString().trim()
  await git(["init", "-q"])
  await git(["config", "user.name", "Fixture"])
  await git(["config", "user.email", "fixture@invalid.example"])
  await writeFile(path.join(directory, ".gitattributes"), "*.txt text eol=lf\n")
  await writeFile(path.join(directory, "source.txt"), "source\r\n")
  await symlink("source.txt", path.join(directory, "link"))
  await git(["add", "."])
  await git(["commit", "-qm", "base"])
  const tree = await git(["rev-parse", "HEAD^{tree}"])
  const index = path.join(directory, ".git/index")
  const before = await readFile(index)
  assert.equal(await checkoutMatchesTree(directory, tree), false, "converted CRLF bytes cannot prove the exact tracked source")
  await writeFile(path.join(directory, "source.txt"), "source\n")
  assert.equal(await checkoutMatchesTree(directory, tree), true)
  await writeFile(path.join(directory, "source.txt"), "edited\r\n")
  assert.equal(await checkoutMatchesTree(directory, tree), false)
  await writeFile(path.join(directory, "source.txt"), "source\n")
  assert.equal(await checkoutMatchesTree(directory, tree), true, "each proof hashes the current bytes")
  await chmod(path.join(directory, "source.txt"), 0o755)
  assert.equal(await checkoutMatchesTree(directory, tree), false)
  await chmod(path.join(directory, "source.txt"), 0o644)
  await rm(path.join(directory, "link"))
  await symlink("elsewhere", path.join(directory, "link"))
  assert.equal(await checkoutMatchesTree(directory, tree), false)
  await rm(path.join(directory, "link"))
  await symlink("source.txt", path.join(directory, "link"))
  await rm(path.join(directory, "source.txt"))
  assert.equal(await checkoutMatchesTree(directory, tree), false)
  assert.deepEqual(await readFile(index), before)
})

test("a planted clean filter cannot mask edited source from full checkout proof", async (t) => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-content-filter-")))
  removeLast(t, directory)
  const git = async (args) => (await runGit(directory, args)).toString().trim()
  await git(["init", "-q"])
  await git(["config", "user.name", "Fixture"])
  await git(["config", "user.email", "fixture@invalid.example"])
  await writeFile(path.join(directory, "source.txt"), "source\n")
  await git(["add", "."])
  await git(["commit", "-qm", "base"])
  const tree = await git(["rev-parse", "HEAD^{tree}"])
  await writeFile(path.join(directory, ".git/info/attributes"), "source.txt filter=mask\n")
  await git(["config", "filter.mask.clean", "printf 'source\\n'"])
  await writeFile(path.join(directory, "source.txt"), "EVIL!!\n")
  assert.equal(await git(["hash-object", "--", "source.txt"]), await git(["rev-parse", "HEAD:source.txt"]), "the planted filter masks the changed bytes")
  assert.equal(await checkoutMatchesTree(directory, tree), false, "filter-normalized bytes never vouch for the checkout")
})
