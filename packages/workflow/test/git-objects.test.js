import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { promisify } from "node:util"
import { gitBinary } from "../src/git-binary.js"
import { boundedCache, closeObjectReaders, commitHeader, createObjectReader, objectTree, objectType, reachable } from "../src/git-objects.js"
import { removeLast } from "./fixtures/remove-last.js"

const execute = promisify(execFile)
const git = async (directory, args) => (await execute(gitBinary(), args, { cwd: directory })).stdout.trim()
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }

test.after(() => closeObjectReaders())

async function repository(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-git-objects-")))
  removeLast(t, directory)
  await git(directory, ["init", "-q", "-b", "main"])
  const commits = []
  for (const name of ["a", "b", "c", "d"]) {
    await writeFile(path.join(directory, name), `${name}\n`)
    await git(directory, ["add", name])
    await git(directory, ["-c", "user.name=F", "-c", "user.email=f@nurel.invalid", "commit", "-qm", name])
    commits.push(await git(directory, ["rev-parse", "HEAD"]))
  }
  return { directory, gitDir: path.join(directory, ".git"), commits }
}

// A stand-in for git that dies on its first `count` starts (death: what it does after reading the
// first request) and then runs the real git.
async function dyingGit(t, count, death = "exit 1") {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-dying-git-")))
  removeLast(t, folder)
  const script = path.join(folder, "git")
  await writeFile(script, `#!/bin/sh\nn=$(cat ${folder}/starts 2>/dev/null || echo 0)\necho $((n + 1)) > ${folder}/starts\nif [ "$n" -lt ${count} ]; then read line; ${death}; fi\nexec ${gitBinary()} "$@"\n`)
  await chmod(script, 0o755)
  const prior = process.env.NUREL_GIT
  process.env.NUREL_GIT = script
  t.after(() => prior === undefined ? delete process.env.NUREL_GIT : process.env.NUREL_GIT = prior)
}

test("concurrent requests share one process and each gets its own answer", async (t) => {
  const repo = await repository(t)
  const reader = createObjectReader(repo.gitDir)
  t.after(() => reader.close())
  const asked = repo.commits.flatMap((commit) => [["info", commit], ["info", `${commit}^{tree}`], ["contents", commit]])
  const answers = await Promise.all(Array.from({ length: 5 }, () => asked).flat().map(([command, object]) => reader.request(command, object)))
  for (const [index, answer] of answers.entries()) {
    const [command, object] = asked[index % asked.length]
    assert.equal(answer.oid, await git(repo.directory, ["rev-parse", object]))
    assert.equal(answer.type, await git(repo.directory, ["cat-file", "-t", object]))
    if (command === "contents") assert.equal(answer.content.toString(), `${await git(repo.directory, ["cat-file", "commit", object])}\n`)
  }
  assert.equal(reader.starts, 1)
})

test("a missing object is answered as missing without restarting or retiring the reader", async (t) => {
  const repo = await repository(t)
  const reader = createObjectReader(repo.gitDir)
  t.after(() => reader.close())
  const missing = Array.from({ length: 20 }, (_, index) => `${index.toString(16).padStart(40, "0")}`)
  assert.deepEqual(await Promise.all(missing.map((oid) => reader.request("contents", oid))), missing.map(() => "missing"))
  assert.equal(await reader.request("info", `${(await git(repo.directory, ["rev-parse", "HEAD:a"]))}^{tree}`), "missing", "a blob has no tree")
  assert.equal((await reader.request("info", repo.commits[0])).type, "commit")
  assert.equal(reader.starts, 1)
  assert.equal(reader.retired, false)
})

test("a process that dies with requests waiting is restarted once and they are answered", async (t) => {
  const repo = await repository(t)
  await dyingGit(t, 1)
  const reader = createObjectReader(repo.gitDir)
  t.after(() => reader.close())
  const answers = await Promise.all(repo.commits.map((commit) => reader.request("info", commit)))
  assert.deepEqual(answers.map((answer) => answer.oid), repo.commits)
  assert.equal(reader.starts, 2)
  assert.equal(reader.retired, false)
})

// The first process hangs until its request's deadline kills it; the retry has a deadline of its own.
test("a request retried after a process hung past its deadline gets a fresh deadline and is answered", async (t) => {
  const repo = await repository(t)
  await dyingGit(t, 1, "exec sleep 30")
  // Long enough for the retry's process to start and answer on a busy machine; its first one hangs for all of it.
  const reader = createObjectReader(repo.gitDir, { timeoutMs: 3000 })
  t.after(() => reader.close())
  assert.equal((await reader.request("info", repo.commits[0]))?.oid, repo.commits[0])
  assert.equal(reader.starts, 2)
  assert.equal(reader.retired, false)
})

test("a second death retires the reader, so callers run plain git", async (t) => {
  const repo = await repository(t)
  await dyingGit(t, 2)
  const reader = createObjectReader(repo.gitDir)
  t.after(() => reader.close())
  assert.equal(await reader.request("info", repo.commits[0]), undefined)
  assert.equal(reader.starts, 2)
  assert.equal(reader.retired, true)
  assert.equal(await reader.request("info", repo.commits[1]), undefined)
  assert.equal(reader.starts, 2, "a retired reader starts nothing")
})

test("oversized object bodies fall back without buffering the object or wedging later requests", async (t) => {
  const repo = await repository(t)
  const reader = createObjectReader(repo.gitDir, { maxObjectBytes: 64 })
  t.after(() => reader.close())
  assert.equal(await reader.request("contents", repo.commits[0]), undefined)
  assert.equal(reader.retired, true)
  assert.equal(reader.starts, 2, "one retry, then callers use plain git")
  assert.equal(await reader.request("info", repo.commits[1]), undefined)
})

test("batch requests accept only immutable object names and supported commands", async (t) => {
  const repo = await repository(t)
  const reader = createObjectReader(repo.gitDir)
  t.after(() => reader.close())
  for (const [command, object] of [["contents", "HEAD"], ["contents", `${repo.commits[0]}\ncontents ${repo.commits[1]}`], ["flush", repo.commits[0]]])
    assert.equal(await reader.request(command, object), undefined)
  assert.equal(reader.starts, 0)
  assert.equal((await reader.request("info", repo.commits[0])).type, "commit")
})

test("an idle reader ends its process and starts a fresh one when asked again", async (t) => {
  const repo = await repository(t)
  const reader = createObjectReader(repo.gitDir, { idleMs: 50 })
  t.after(() => reader.close())
  assert.equal((await reader.request("info", repo.commits[0])).type, "commit")
  const pid = reader.pid
  assert.ok(alive(pid))
  for (let waited = 0; alive(pid) && waited < 5000; waited += 25) await setTimeout(25)
  assert.equal(alive(pid), false)
  assert.equal(reader.pid, undefined)
  assert.equal((await reader.request("info", repo.commits[1])).type, "commit")
  assert.equal(reader.starts, 2)
  assert.equal(reader.retired, false, "closing when idle is not a death")
})

test("closing a reader kills its process and answers waiting and later requests with undefined", async (t) => {
  const repo = await repository(t)
  const reader = createObjectReader(repo.gitDir)
  await reader.request("info", repo.commits[0])
  const pid = reader.pid
  const waiting = reader.request("contents", repo.commits[1])
  reader.close()
  assert.equal(await waiting, undefined)
  assert.equal(await reader.request("info", repo.commits[2]), undefined)
  for (let waited = 0; alive(pid) && waited < 5000; waited += 25) await setTimeout(25)
  assert.equal(alive(pid), false)
})

test("an idle reader does not keep Node.js running", async (t) => {
  const repo = await repository(t)
  const started = Date.now()
  const { stdout } = await execute(process.execPath, ["--input-type=module", "-e",
    `const { createObjectReader } = await import(${JSON.stringify(new URL("../src/git-objects.js", import.meta.url).href)})
     const answer = await createObjectReader(${JSON.stringify(repo.gitDir)}, { idleMs: 60000 }).request("info", ${JSON.stringify(repo.commits[0])})
     console.log(answer.type)`], { timeout: 30000 })
  assert.equal(stdout.trim(), "commit")
  assert.ok(Date.now() - started < 30000)
})

test("trees, types, parents and ancestry match git and are cached per repository", async (t) => {
  const repo = await repository(t)
  for (const commit of repo.commits) {
    assert.equal(await objectTree(repo.gitDir, commit), await git(repo.directory, ["rev-parse", `${commit}^{tree}`]))
    assert.equal(await objectType(repo.gitDir, commit), "commit")
    const header = await commitHeader(repo.gitDir, commit)
    assert.deepEqual([commit, ...header.parents].join(" "), await git(repo.directory, ["rev-list", "--parents", "-n", "1", commit]))
  }
  assert.equal(await reachable(repo.gitDir, repo.commits[0], repo.commits[3]), true)
  assert.equal(await reachable(repo.gitDir, repo.commits[3], repo.commits[0]), undefined, "not an ancestor is left to git")
  assert.equal(await reachable(repo.gitDir, repo.commits[0], repo.commits[3], 2), undefined, "a walk past its limit is left to git")
  // Answers are cached: they hold even after the repository's objects are gone.
  await rm(path.join(repo.gitDir, "objects"), { recursive: true, force: true })
  closeObjectReaders()
  assert.equal(await objectTree(repo.gitDir, repo.commits[2]), await objectTree(repo.gitDir, repo.commits[2]))
  assert.ok(await objectTree(repo.gitDir, repo.commits[2]))
  assert.equal(await objectTree(repo.gitDir, "f".repeat(40)), undefined)
})

test("the answer cache forgets its least recently used entry beyond its bound", () => {
  const cache = boundedCache(3)
  for (const key of ["a", "b", "c"]) cache.set(key, key.toUpperCase())
  assert.equal(cache.get("a"), "A")
  cache.set("d", "D")
  assert.equal(cache.size, 3)
  assert.equal(cache.get("b"), undefined, "b was least recently used")
  assert.deepEqual(["a", "c", "d"].map((key) => cache.get(key)), ["A", "C", "D"])
  cache.set("c", "C2")
  cache.set("e", "E")
  assert.equal(cache.get("a"), undefined)
  assert.equal(cache.get("c"), "C2")
})
