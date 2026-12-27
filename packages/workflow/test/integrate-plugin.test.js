import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import integratePlugin from "../src/integrate-plugin.js"
import { integrate, openIntegration } from "../src/team-integrate.js"
import { pluginTool } from "../src/plugin-api.js"
import { repository } from "./fixtures/team-repo.js"
import { removeLast } from "./fixtures/remove-last.js"

const moduleURL = new URL("../src/team-integrate.js", import.meta.url).href
const storeURL = new URL("../src/team-store.js", import.meta.url).href
const request = (repo, candidate, base) => ({ taskID: repo.taskID, target: "main", base, candidate })
const claims = (repo) => repo.store.records("integrations/claims").list()
const call = (tool, callID, sessionID = "ses_main") => ({ tool, sessionID, callID })
const failed = (callID, status = "error", { tool = "read", sessionID = "ses_main", metadata } = {}) => ({ event: { type: "message.part.updated", properties: { part: { type: "tool", sessionID, tool, callID, state: { status, ...metadata ? { metadata } : {} } } } } })
// What the runtime publishes 250 ms after an abort for a tool part that has not finished yet.
const interrupted = (callID, tool) => failed(callID, "error", { tool, metadata: { interrupted: true } })
const MAY_RUN = /: an interrupted (\w+) may still be running; its claim frees when it finishes, or when NurelCode restarts \(\/restart keeps the session\)\)$/

// One plugin Instance per directory, as OpenCode loads it for the root and each worktree.
const gate = (repo, directory = repo.directory, options = {}) => integratePlugin({ directory }, { workspace: repo.directory, ...options })

test("a root tool claims its own execution before running and releases it after; ungated tools never claim", async (t) => {
  const repo = await repository(t)
  const hooks = await gate(repo)
  const args = { filePath: "src/app.js" }
  await hooks["tool.execute.before"](call("read", "call_1"), { args })
  assert.equal((await claims(repo)).length, 1)
  await hooks["tool.execute.after"]({ ...call("read", "call_1"), args }, { output: "x" })
  assert.equal((await claims(repo)).length, 0)
  // Plan and objection tools only write .nurel/team records, like the goal tools; a headless main's
  // wait for its team must never hold up the merge it waits for.
  for (const tool of ["todowrite", "question", "task", "workflow_message", "workflow_agent_result", "workflow_plan_set", "workflow_plan_revise", "workflow_plan_status", "workflow_plan_complete", "workflow_objection_resolve", "workflow_team_wait"])
    await hooks["tool.execute.before"](call(tool, `call_${tool}`), { args: {} })
  assert.equal((await claims(repo)).length, 0)
})

test("a headless wait leaves a concurrent main-tree write claimed until it finishes, then the merge proceeds", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "3\n" })
  const hooks = await gate(repo)
  const waiting = {}
  const writing = {}
  await hooks["tool.execute.before"](call("workflow_team_wait", "call_wait"), { args: waiting })
  await hooks["tool.execute.before"](call("write", "call_write"), { args: writing })
  assert.equal((await claims(repo)).length, 1)
  const blocked = await integrate(repo.store, request(repo, candidate, base), { drainMs: 100 })
  assert.equal(blocked.outcome, "busy")
  assert.match(blocked.detail, /^Main-tree tools are still running: write \(ses_main, started \d+s ago; the merge goes ahead once it finishes\)$/)
  assert.equal(repo.head().commit, base.commit)
  await hooks["tool.execute.after"]({ ...call("write", "call_write"), args: writing }, { output: "" })
  assert.equal((await integrate(repo.store, request(repo, candidate, base))).outcome, "merged", "the wait itself does not block integration")
  await hooks["tool.execute.after"]({ ...call("workflow_team_wait", "call_wait"), args: waiting }, { output: "" })
  assert.equal((await claims(repo)).length, 0)
})

test("a rejected tool is released by its error part event; a reused call id is ambiguous for good and only after hooks release it", async (t) => {
  const repo = await repository(t)
  const hooks = await gate(repo)
  await hooks["tool.execute.before"](call("read", "call_missing"), { args: {} })
  await hooks.event(failed("call_missing"))
  assert.equal((await claims(repo)).length, 0, "OpenCode skips tool.execute.after when a tool throws")
  const first = {}
  const second = {}
  await hooks["tool.execute.before"](call("bash", "call_same"), { args: first })
  await hooks["tool.execute.before"](call("bash", "call_same"), { args: second })
  await hooks.event(failed("call_same", "completed", { tool: "bash" }))
  assert.equal((await claims(repo)).length, 2, "which execution ended is unknown, so both stay claimed")
  await hooks["tool.execute.after"]({ ...call("bash", "call_same"), args: first }, { output: "" })
  assert.equal((await claims(repo)).length, 1, "the after hook releases exactly its own execution")
  await hooks.event(failed("call_same", "error", { tool: "bash" }))
  assert.equal((await claims(repo)).length, 1, "a late event from the first execution never releases the second")
  await hooks["tool.execute.after"]({ ...call("bash", "call_same"), args: second }, { output: "" })
  assert.equal((await claims(repo)).length, 0)
  // Sequential reuse: the first execution's delayed event arrives after the second claimed.
  const earlier = {}
  await hooks["tool.execute.before"](call("read", "call_again"), { args: earlier })
  await hooks["tool.execute.after"]({ ...call("read", "call_again"), args: earlier }, { output: "" })
  const later = {}
  await hooks["tool.execute.before"](call("read", "call_again"), { args: later })
  await hooks.event(failed("call_again", "completed"))
  assert.equal((await claims(repo)).length, 1)
  await hooks["tool.execute.after"]({ ...call("read", "call_again"), args: later }, { output: "" })
  assert.equal((await claims(repo)).length, 0)
  // OpenCode marks a tool still running 250 ms after an abort as interrupted before it
  // has actually stopped, so that event never releases; the tool's own after hook does.
  const slow = {}
  await hooks["tool.execute.before"](call("bash", "call_slow"), { args: slow })
  const interrupted = failed("call_slow", "error", { tool: "bash" })
  interrupted.event.properties.part.state.metadata = { interrupted: true }
  await hooks.event(interrupted)
  assert.equal((await claims(repo)).length, 1)
  await hooks["tool.execute.after"]({ ...call("bash", "call_slow"), args: slow }, { output: "" })
  assert.equal((await claims(repo)).length, 0)
})

test("an interrupted NurelCode tool whose after hook never runs is released exactly when its own execute settles", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "3\n" })
  const hooks = await gate(repo)
  // NurelCode's tools come from the production factory, here over a stand-in for the runtime's plugin API.
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-own-tool-"))
  removeLast(t, directory)
  const api = path.join(directory, ".opencode/node_modules/@opencode-ai/plugin")
  await mkdir(api, { recursive: true })
  await writeFile(path.join(api, "package.json"), JSON.stringify({ type: "module", exports: { "./tool": { import: "./tool.js" } } }))
  await writeFile(path.join(api, "tool.js"), "export const tool = Object.assign((definition) => definition, { schema: {} })\n")
  // workflow_git_init waits on its permission prompt when the turn is interrupted.
  const prompt = Promise.withResolvers()
  const gitInit = (await pluginTool({ directory }))({ description: "git init", args: {}, execute: () => prompt.promise })
  // The runtime hands the same args object to tool.execute.before, the tool's execute and tool.execute.after.
  const args = { commit: true }
  await hooks["tool.execute.before"](call("workflow_git_init", "call_init"), { args })
  const execution = gitInit.execute(args, { sessionID: "ses_main", messageID: "msg_1", callID: "call_init", abort: new AbortController().signal })
  await hooks.event(interrupted("call_init", "workflow_git_init"))
  const waiting = await integrate(repo.store, request(repo, candidate, base), { drainMs: 300 })
  assert.equal(waiting.outcome, "busy", "the execute has not settled, so its claim holds")
  assert.match(waiting.detail, /^Main-tree tools are still running: workflow_git_init \(ses_main, started \d+s ago, interrupted \d+s ago: /)
  assert.equal(waiting.detail.match(MAY_RUN)?.[1], "workflow_git_init")
  // Rejecting the prompt ends the execute with an error, so the runtime never calls tool.execute.after.
  prompt.reject(new Error("The user rejected permission to use this specific tool call."))
  await assert.rejects(execution, /rejected permission/)
  assert.deepEqual(await claims(repo), [])
  assert.equal((await integrate(repo.store, request(repo, candidate, base))).outcome, "merged")
})

test("an interrupted external tool that ignores the abort keeps its claim however long it runs, so its late write never meets a merge", { timeout: 30000 }, async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
  const hooks = await gate(repo)
  // A custom, MCP or plugin tool with no cancellation bound: still pending after its part was marked.
  const args = { path: "src/app.js" }
  const writer = Promise.withResolvers()
  const finished = writer.promise.then(async () => {
    await writeFile(path.join(repo.directory, "src/app.js"), "export const app = 'late'\n")
    await hooks["tool.execute.after"]({ ...call("external_slow_writer", "call_slow"), args }, { output: "" })
  })
  await hooks["tool.execute.before"](call("external_slow_writer", "call_slow"), { args })
  await hooks.event(interrupted("call_slow", "external_slow_writer"))
  // Longer than the 10 s settle window an earlier fix gave such a tool before taking its claim.
  const blocked = await integrate(repo.store, request(repo, candidate, base), { drainMs: 11000 })
  assert.equal(blocked.outcome, "busy", "no amount of quiet time is evidence that the tool stopped")
  assert.equal(blocked.detail.match(MAY_RUN)?.[1], "external_slow_writer")
  assert.equal((await claims(repo)).length, 1)
  assert.equal(repo.head().commit, base.commit, "nothing merged")
  writer.resolve()
  await finished
  assert.deepEqual(await claims(repo), [], "its after hook released it")
  // The tool's write is main's own uncommitted work now: the merge refuses rather than overwrite it.
  const after = await integrate(repo.store, request(repo, candidate, base))
  assert.equal(after.outcome, "dirty")
  assert.equal(repo.head().commit, base.commit)
  assert.equal(await readFile(path.join(repo.directory, "src/app.js"), "utf8"), "export const app = 'late'\n")
})

test("an interrupted external tool is released by a later terminal part event that is not the interrupt mark", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const hooks = await gate(repo)
  await hooks["tool.execute.before"](call("bash", "call_sleep"), { args: {} })
  await hooks.event(interrupted("call_sleep", "bash"))
  assert.equal((await claims(repo)).length, 1)
  await hooks.event(failed("call_sleep", "completed", { tool: "bash" }))
  assert.deepEqual(await claims(repo), [])
  assert.equal((await integrate(repo.store, request(repo, repo.commit(base.commit, { "src/app.js": "3\n" }), base))).outcome, "merged")
})

test("an event releases only the same session's same tool call: another session or tool reusing the id never frees it", async (t) => {
  const repo = await repository(t)
  const hooks = await gate(repo)
  await hooks["tool.execute.before"](call("bash", "call_shared", "ses_a"), { args: {} })
  await hooks.event(failed("call_shared", "completed", { tool: "webfetch", sessionID: "ses_b" }))
  await hooks.event(failed("call_shared", "completed", { tool: "bash", sessionID: "ses_b" }))
  await hooks.event(failed("call_shared", "completed", { tool: "webfetch", sessionID: "ses_a" }))
  assert.equal((await claims(repo)).length, 1)
  await hooks.event(failed("call_shared", "error", { tool: "bash", sessionID: "ses_a" }))
  assert.equal((await claims(repo)).length, 0)
})

// File modes do not bind root, so the unusable store cannot be made there.
test("while the team records cannot be used, main's tools run unclaimed, and a merge opened once they can waits for them", { skip: process.getuid?.() === 0 }, async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const hooks = await gate(repo)
  const records = path.join(repo.directory, ".nurel", "team")
  await chmod(records, 0)
  t.after(() => chmod(records, 0o700).catch(() => {}))
  const running = {}
  await hooks["tool.execute.before"](call("bash", "call_off"), { args: running })
  await chmod(records, 0o700)
  assert.deepEqual(await claims(repo), [], "no claim could be recorded")
  const blocked = await integrate(repo.store, request(repo, repo.commit(base.commit, { "src/app.js": "3\n" }), base), { drainMs: 100 })
  assert.equal(blocked.outcome, "busy")
  assert.match(blocked.detail, /^Main-tree tools are still running: bash \(ses_main, started \d+s ago; the merge goes ahead once it finishes\)$/)
  await hooks["tool.execute.after"]({ ...call("bash", "call_off"), args: running }, { output: "" })
  assert.equal((await integrate(repo.store, request(repo, repo.commit(base.commit, { "src/app.js": "3\n" }), base))).outcome, "merged")
})

test("a refused attempt counts as a reuse: its error event never frees an earlier live claim with the same identity", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const hooks = await gate(repo, repo.directory, { waitMs: 50 })
  const running = {}
  await hooks["tool.execute.before"](call("bash", "call_x"), { args: running })
  const merged = await integrate(repo.store, request(repo, repo.commit(base.commit, { "src/app.js": "3\n" }), base), {
    drainMs: 5000,
    afterPhase: async (phase) => {
      if (phase !== "draining") return
      await assert.rejects(hooks["tool.execute.before"](call("bash", "call_x"), { args: {} }), /being merged/)
      await hooks.event(failed("call_x", "error", { tool: "bash" }))
      assert.equal((await claims(repo)).length, 1, "the refused attempt's error leaves the running claim")
      await hooks["tool.execute.after"]({ ...call("bash", "call_x"), args: running }, { output: "" })
    },
  })
  assert.equal(merged.outcome, "merged")
})

test("root tools wait while an integration runs, then proceed; a long wait refuses with a clear message", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
  const hooks = await gate(repo)
  const impatient = await gate(repo, repo.directory, { waitMs: 100 })
  let waited
  let settled = false
  let refusal
  const merged = await integrate(repo.store, request(repo, candidate, base), {
    afterPhase: async (phase) => {
      if (phase !== "draining") return
      waited = hooks["tool.execute.before"](call("edit", "call_edit"), { args: {} }).then(() => { settled = true })
      refusal = await impatient["tool.execute.before"](call("read", "call_read"), { args: {} }).then(() => undefined, (error) => error)
      await delay(150)
      assert.equal(settled, false, "the edit waits while the integration is open")
    },
  })
  assert.equal(merged.outcome, "merged")
  await waited
  assert.equal(settled, true)
  assert.match(refusal?.message ?? "", /being merged into the main checkout/)
  assert.equal((await claims(repo)).length, 1, "the waiting edit was admitted after the merge")
})

test("root tools refuse while an integration is unknown and name the reconcile command; subdirectories are gated too", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
  const elsewhere = repo.commit(base.commit, { "src/other.js": "other\n" })
  const unknown = await integrate(repo.store, request(repo, candidate, base), { afterPhase: (phase) => { if (phase === "tree-updated") repo.git(["update-ref", "refs/heads/main", elsewhere.commit]) } })
  assert.equal(unknown.outcome, "unknown")
  for (const directory of [repo.directory, path.join(repo.directory, "src")]) {
    const hooks = await gate(repo, directory)
    await assert.rejects(hooks["tool.execute.before"](call("bash", `call_${directory.length}`), { args: {} }), new RegExp(`${unknown.intentID}.*nurelcode team reconcile`, "s"))
  }
  assert.equal((await claims(repo)).length, 0)
})

test("coder and review worktrees under .nurel are never gated", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const elsewhere = repo.commit(base.commit, { "src/other.js": "other\n" })
  await integrate(repo.store, request(repo, repo.commit(base.commit, { "src/app.js": "3\n" }), base), { afterPhase: (phase) => { if (phase === "tree-updated") repo.git(["update-ref", "refs/heads/main", elsewhere.commit]) } })
  const worktree = path.join(repo.directory, ".nurel", "worktrees", repo.taskID)
  await mkdir(worktree, { recursive: true })
  const hooks = await gate(repo, worktree)
  assert.equal(hooks["tool.execute.before"], undefined)
  assert.equal((await openIntegration(repo.store)).phase, "unknown")
})

test("a leftover past the file update is finished when the gate loads, before any tool runs", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
  await assert.rejects(integrate(repo.store, request(repo, candidate, base), { afterPhase: (phase) => { if (phase === "tree-updated") throw new Error("crash") } }), /crash/)
  await gate(repo)
  assert.equal(await openIntegration(repo.store), undefined)
  assert.deepEqual(repo.checkout(), { ref: candidate.commit, index: candidate.tree, status: "" })
})

test("a merge stalled in this process names itself, its age, its deadline and the merge lock's holder; its watchdog then lets waiting tools go on", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const hooks = await gate(repo)
  const impatient = await gate(repo, repo.directory, { waitMs: 200 })
  const seen = { refusal: undefined, waiting: undefined, intent: undefined }
  const stopped = await integrate(repo.store, request(repo, repo.commit(base.commit, { "src/app.js": "3\n" }), base), {
    watchdogMs: 1500,
    verify: async () => {
      seen.intent = await openIntegration(repo.store)
      seen.refusal = await impatient["tool.execute.before"](call("read", "call_read"), { args: {} }).then(() => undefined, (error) => error)
      seen.waiting = hooks["tool.execute.before"](call("edit", "call_edit"), { args: {} })
      return new Promise(() => {})
    },
  })
  assert.equal(stopped.outcome, "aborted")
  assert.match(seen.refusal?.message ?? "", new RegExp(`^A coder's work is being merged into the main checkout: integration ${seen.intent.id} for ${repo.taskID} has been draining for \\d+s; `
    + `it cancels itself at ${new Date(seen.intent.deadlineAt).toISOString().replaceAll(".", "\\.")}\\. The merge lock is held by another operation of this NurelCode process \\(integrate\\) since \\S+ \\(\\d+s\\)\\. Try again in a moment\\.$`))
  await seen.waiting
  assert.equal((await claims(repo)).length, 1, "the waiting edit was admitted once the watchdog stopped the merge")
})

test("a merge stalled in another process where even its watchdog cannot run names its holder, and closes at its deadline so tools go on", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "3\n" })
  // The holder's event loop never runs again once its settlement check starts, so its own watchdog never fires.
  const script = `const api = await import(${JSON.stringify(moduleURL)}); const { teamStore } = await import(${JSON.stringify(storeURL)}); `
    + "await api.integrate(await teamStore(process.argv[1]), JSON.parse(process.argv[2]), { watchdogMs: 1500, verify: async () => { process.stdout.write(\"stalled\"); await new Promise((resolve) => setTimeout(resolve, 200)); for (;;) {} } })"
  const holder = spawn(process.execPath, ["--input-type=module", "-e", script, repo.directory, JSON.stringify(request(repo, candidate, base))])
  t.after(() => holder.kill("SIGKILL"))
  await new Promise((resolve, reject) => { holder.stdout.once("data", resolve); holder.once("exit", reject) })
  const intent = await openIntegration(repo.store)
  const impatient = await gate(repo, repo.directory, { waitMs: 200 })
  const refusal = await impatient["tool.execute.before"](call("read", "call_read"), { args: {} }).then(() => undefined, (error) => error)
  assert.match(refusal?.message ?? "", new RegExp(`^A coder's work is being merged into the main checkout: integration ${intent.id} for ${repo.taskID} has been draining for \\d+s; `
    + `it cancels itself at ${new Date(intent.deadlineAt).toISOString().replaceAll(".", "\\.")}\\. The merge lock is held by process ${holder.pid} on this machine \\(integrate\\) since \\S+ \\(\\d+s\\)\\. Try again in a moment\\.$`))
  const patient = await gate(repo, repo.directory, { waitMs: 30000 })
  const started = Date.now()
  await patient["tool.execute.before"](call("edit", "call_edit"), { args: {} })
  assert.ok(Date.now() - started < 15000, `admitted at the intent's deadline, not at the end of the tool's 30 s wait: ${Date.now() - started} ms`)
  assert.equal(await openIntegration(repo.store), undefined)
  assert.match((await repo.store.records("integrations").read(`${intent.id}.json`)).detail, /past its deadline/)
  assert.equal(repo.head().commit, base.commit)
})

test("Main cannot import a managed task or its candidate files around review", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "3\n" })
  const branch = "nurel-" + repo.taskID.slice(5)
  repo.git(["branch", branch, candidate.commit])
  const pin = repo.commit(base.commit, { "src/app.js": "4\n" })
  repo.git(["update-ref", `refs/nurel/candidates/${repo.taskID}/${pin.commit}`, pin.commit])
  const hooks = await gate(repo)
  for (const command of [`git cherry-pick ${pin.commit} && git status`, `git cherry-pick ${candidate.commit.slice(0, 12)}`, `git merge --no-ff ${branch}`,
    `git show ${pin.commit}:src/app.js > src/app.js && git add src/app.js && git commit -m import`,
    `git show '${branch}:src/app.js'>>"src/another file.js"`,
    `git cat-file blob ${pin.commit.slice(0, 8)}:src/app.js | tee src/app.js`,
    `git show ${branch}:src/app.js | grep -o vm > index.html`, `git show ${branch}:src/app.js | rg -o vm | sort -o index.html`,
    `git diff HEAD..${candidate.commit} | git apply -`, `git archive ${branch} | tar xf -`,
    `git show --output=rewrite.patch ${pin.commit}`, `git checkout ${branch} -- src/app.js`,
    `git restore --source=${pin.commit} -- src/app.js`, `git restore -s ${branch} src/app.js`,
    `bash -c 'git show ${pin.commit}:src/app.js > src/app.js'`, `git reset --hard ${pin.commit}`]) {
    await assert.rejects(hooks["tool.execute.before"](call("bash", command), { args: { command } }), /workflow_task_integrate/)
  }
  assert.equal((await claims(repo)).length, 0)
  for (const command of [`git show ${candidate.commit}`, `git show ${pin.commit}:src/app.js | head`,
    `git show ${branch}:index.html | grep -o "vm-[a-z-]*" | sort | uniq -c | head -50; git log --oneline ${branch} -2`,
    `git show ${branch}:src/app.js > /dev/null`, `git show ${pin.commit}:src/app.js > "${path.dirname(repo.directory)}/outside.html"`,
    `git show ${branch}:src/app.js && echo done > report.txt`, `git restore -- ${branch}`,
    `git show ${base.commit}:src/app.js > src/app.js`, `git cherry-pick ${base.commit}`, "git merge my-feature"]) {
    const args = { command }
    await hooks["tool.execute.before"](call("bash", command), { args })
    await hooks["tool.execute.after"]({ ...call("bash", command), args }, {})
  }
})

test("Main can inspect an active worktree before submission but cannot copy it into the project", async (t) => {
  const repo = await repository(t)
  const hooks = await gate(repo)
  const src = `.nurel/worktrees/${repo.taskID}/index.html`
  for (const command of [`cp ${src} ./index.html && git add index.html`, `install -m 644 "${src}" ./index.html`,
    `cat '${src}' > index.html`, `cat ${src} | tee index.html`, `cp -t . ${src}`, `rsync -a ${src} ./`,
    `set -e\nW=.nurel/worktrees\nmkdir -p test\ncp $W/${repo.taskID}/engine.js engine.js`,
    `W=".nurel/worktrees"; SRC="$W/${repo.taskID}"; cat "\${SRC}/index.html" > index.html`,
    `export W=.nurel/worktrees; cd "$W/${repo.taskID}" && cp index.html ../../../`,
    `cd .nurel/worktrees/${repo.taskID} && cp index.html ../../../`]) {
    await assert.rejects(hooks["tool.execute.before"](call("bash", command), { args: { command } }), /workflow_task_integrate/, command)
  }
  for (const command of [`cat ${src}`, `cd .nurel/worktrees/${repo.taskID} && grep -o vm index.html | grep -o x | cut -c1-400 | head -20`,
    `W=.nurel/worktrees; cat "$W/${repo.taskID}/index.html"`,
    `W=.nurel/worktrees; W=public; cp "$W/${repo.taskID}/index.html" ./index.html`,
    `wc -c ${src} && echo ok > check.txt`, `cp ${src} ../outside.html`]) {
    const args = { command }
    await hooks["tool.execute.before"](call("bash", command), { args })
    await hooks["tool.execute.after"]({ ...call("bash", command), args }, {})
  }
  assert.equal((await claims(repo)).length, 0)
})
