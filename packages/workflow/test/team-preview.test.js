import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { previewTasks } from "../src/team-preview.js"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { removeLast } from "./fixtures/remove-last.js"

async function fixture(t, settings) {
  const cache = await mkdtemp(path.join(tmpdir(), "nurel-preview-test-"))
  removeLast(t, cache)
  const setup = await rebaseTask(t, settings)
  const env = { ...process.env, XDG_CACHE_HOME: cache }
  const tasks = [setup.task.id]
  const run = (check, ids = tasks, signal) => previewTasks(setup.store, setup.coordinator, { tasks: ids, check }, { env, signal })
  const clean = async () => {
    const entries = await readdir(cache, { recursive: true })
    assert.deepEqual(entries.filter((name) => /^(run-|owner.json)/.test(path.basename(name))), [])
  }
  return { ...setup, clean, run, cache }
}

test("preview combines two real ready candidates without publishing a merge or touching user files", async (t) => {
  const testCommand = "node -e \"console.log(require('node:fs').readdirSync('src/api').join(','))\""
  const first = await fixture(t, { testCommand, candidateFiles: { "one.js": "one" } })
  const second = await rebaseTask(t, { shared: first, agent: "second", sessionID: "ses_second", reviewSession: "ses_review_second",
    testCommand, candidateFiles: { "two.js": "two" } })
  const tasks = [first.task.id, second.task.id]
  const before = await first.git(["worktree", "list", "--porcelain"])
  const file = path.join(first.workspace, "src/api/app.js")
  await writeFile(file, "my uncommitted work")
  const result = await first.run("test", tasks)
  assert.equal(result.passed, true, JSON.stringify(result))
  assert.match(result.output, /app.js,one.js,two.js/)
  assert.equal(await readFile(file, "utf8"), "my uncommitted work")
  assert.equal(await first.git(["worktree", "list", "--porcelain"]), before)
  for (const id of tasks) assert.equal((await first.store.task(id)).state, "ready")
  await assert.rejects(first.run("combine", [tasks[0], tasks[0]]), /distinct/)
  await first.clean()
})

test("preview reports a real conflict, preserves the candidate and cleans its scratch", async (t) => {
  const setup = await fixture(t)
  await setup.advance({ conflict: true })
  const result = await setup.run("combine")
  assert.deepEqual(result.conflicts, ["src/api/app.js"])
  assert.equal(result.passed, false)
  assert.equal((await setup.store.task(setup.task.id)).state, "ready")
  await setup.clean()
})

test("a cancelled preview releases its checkout and the next call retires only an owned abandoned run", async (t) => {
  const setup = await fixture(t, { testCommand: 'case "$PWD" in */run-*) sleep 60;; *) true;; esac' })
  const controller = new AbortController()
  const pending = setup.run("test", undefined, controller.signal)
  const { setTimeout: delay } = await import("node:timers/promises")
  const until = Date.now() + 6000
  const owner = async () => (await readdir(setup.cache, { recursive: true })).find((entry) => entry.endsWith("owner.json"))
  while (!await owner() && Date.now() < until) await delay(25)
  const file = await owner()
  await delay(350)
  controller.abort()
  await assert.rejects(pending, /abort/i)
  await setup.clean()
  const folder = path.dirname(path.join(setup.cache, file))
  const name = "run-aBc123"
  const scratch = path.join(folder, name)
  await mkdir(scratch)
  const { lstat } = await import("node:fs/promises")
  const info = await lstat(scratch)
  await writeFile(path.join(folder, "sentinel"), "keep")
  await writeFile(path.join(setup.cache, file), JSON.stringify({ name, ino: info.ino, dev: info.dev }))
  assert.ok((await setup.run("combine")).passed)
  assert.equal(await readFile(path.join(folder, "sentinel"), "utf8"), "keep")
  await setup.clean()
})

test("an integration playthrough keeps its preview in the gallery after the checkout is removed", async (t) => {
  const { testBrowser } = await import("./fixtures/browser.js")
  if (!await testBrowser()) return t.skip("needs Chromium")
  const setup = await fixture(t, { baseFiles: {
    "package.json": JSON.stringify({ scripts: { dev: "node serve.cjs" } }),
    "serve.cjs": `const label = require("node:fs").readFileSync("src/api/app.js","utf8").trim()
require("node:http").createServer((req,res)=>{res.writeHead(200,{"Content-Type":"text/html"})
res.end('<button onclick="this.id=this.textContent;this.textContent=123">'+label+'</button>')}).listen(+process.env.PORT,"127.0.0.1")`,
    "test/journey.json": JSON.stringify({ version: 1, width: 480, height: 320, steps: [
      { name: "launch", expect: { visible: ["button"] } },
      { name: "start", actions: [{ type: "click", selector: "button" }], expect: { visible: ["#candidate"] } },
    ] }),
  } })
  const result = await setup.run("play")
  assert.equal(result.passed, true, result.summary)
  const shot = JSON.parse(await readFile(path.join(setup.workspace, ".nurel/screenshots", result.cite.split(" ")[1] + ".json")))
  assert.equal(shot.title, "Integration preview")
  assert.equal(shot.integrationPreview.tree, result.tree)
  assert.equal(shot.integrationPreview.candidates[0].id, setup.task.id)
  await setup.clean()
})

test("a green command cannot certify changed sources or affect the real checkout", async (t) => {
  const setup = await fixture(t, { testCommand: 'case "$PWD" in */run-*) echo replaced > src/api/app.js;; *) true;; esac' })
  const result = await setup.run("test")
  assert.equal(result.passed, false)
  assert.equal(result.stale, true)
  assert.equal(await readFile(path.join(setup.workspace, "src/api/app.js"), "utf8"), "base\n")
  await setup.clean()
})

test("draft plays a committed writer alongside a pending review without running setup or granting approval", async (t) => {
  const { testBrowser } = await import("./fixtures/browser.js")
  if (!await testBrowser()) return t.skip("needs Chromium")
  const { reviewTask } = await import("./fixtures/review-task.js")
  const { snapshot } = await import("./fixtures/team-snapshot.js")
  const { createTaskWorktree, commitTask } = await import("../src/team-worktree.js")
  const cache = await mkdtemp(path.join(tmpdir(), "nurel-draft-"))
  removeLast(t, cache)
  const pending = await reviewTask(t, { request: false, setupCommand: "exit 1", baseFiles: {
    "index.html": '<button id="go">Start</button><script src="game.js"></script>',
    "test/journey.json": JSON.stringify({ version: 1, steps: [
      { name: "launch", expect: { visible: ["#go"] } },
      { name: "play", actions: [{ type: "click", selector: "#go" }], expect: { visible: ["#playing"] } },
    ] }),
  } })
  const writer = snapshot("front")
  writer.permission.maximumPaths = writer.permission.taskPaths = ["game.js"]
  const store = pending.store
  let task = await store.createTask({ coordinator: pending.coordinator, snapshot: writer, title: "Game", prompt: "Add button behavior",
    baseCommit: pending.task.baseCommit, baseTree: pending.task.baseTree })
  await createTaskWorktree(pending.workspace, task)
  const script = path.join(task.worktree, "game.js")
  await writeFile(script, 'go.onclick = function () { this.id = "playing"; this.textContent = "Playing" }')
  await commitTask(pending.workspace, task, "feat: start game")
  task = await store.bindSession(task.id, { revision: task.revision, sessionID: "ses_front" })
  task = await store.transition(task.id, { revision: task.revision, state: "running" })
  const tasks = [pending.task.id, task.id]
  const run = (check) => previewTasks(store, pending.coordinator, { tasks, check }, { env: { ...process.env, XDG_CACHE_HOME: cache } })
  const worktrees = await pending.git(["worktree", "list", "--porcelain"])
  const result = await run("draft")
  assert.equal(result.reachedEnd, true, result.summary)
  assert.equal(result.passed, undefined)
  assert.equal(result.draft, true)
  const shot = JSON.parse(await readFile(path.join(pending.workspace, ".nurel/screenshots", result.cite.split(" ")[1] + ".json")))
  assert.equal(shot.title, "Unreviewed draft")
  assert.equal(shot.integrationPreview.check, "draft")
  assert.deepEqual(shot.integrationPreview.candidates.map((item) => item.id), tasks)
  for (const check of ["combine", "test", "play"]) await assert.rejects(run(check), /ready/)
  assert.equal((await store.task(task.id)).state, "running")
  assert.equal((await store.task(pending.task.id)).state, "waiting-review")
  await assert.rejects(readFile(path.join(pending.workspace, "game.js")), { code: "ENOENT" })
  await writeFile(path.join(pending.workspace, ".nurel/testing.json"), JSON.stringify({ serve: null }))
  await assert.rejects(run("draft"), /static index.html/)
  await writeFile(script, "changed")
  await assert.rejects(run("draft"), /clean/)
  assert.equal(await pending.git(["worktree", "list", "--porcelain"]), worktrees)
  assert.ok(!(await readdir(cache, { recursive: true })).some((name) => path.basename(name).startsWith("run-")))
})
