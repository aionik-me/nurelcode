import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { once } from "node:events"
import path from "node:path"
import { interruptExecution } from "../src/tool-executions.js"
import { readTeamLog } from "../src/team-log.js"
import { claimTool, integrate, openIntegration, recoverIntegration, releaseTool, resolveIntegration } from "../src/team-integrate.js"
import { repository } from "./fixtures/team-repo.js"
import { removeLast } from "./fixtures/remove-last.js"

const moduleURL = new URL("../src/team-integrate.js", import.meta.url).href
const storeURL = new URL("../src/team-store.js", import.meta.url).href
const request = (repo, candidate, base) => ({ taskID: repo.taskID, target: "main", base, candidate })
const final = (repo, result) => repo.store.records("integrations").read(`${result.intentID}.json`)

test("an approved single-parent candidate lands tree first, then the ref, and leaves a final record", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n", "src/new.js": "export const added = 1\n", "README.md": null })
  const result = await integrate(repo.store, request(repo, candidate, base))
  assert.equal(result.outcome, "merged")
  assert.deepEqual(repo.checkout(), { ref: candidate.commit, index: candidate.tree, status: "" })
  assert.equal(await readFile(path.join(repo.directory, "src/new.js"), "utf8"), "export const added = 1\n")
  assert.equal(await openIntegration(repo.store), undefined)
  const record = await final(repo, result)
  assert.deepEqual([record.phase, record.outcome, record.taskID, record.new.commit], ["done", "merged", repo.taskID, candidate.commit])
  assert.equal(repo.git(["reflog", "-1", "--format=%gs", "refs/heads/main"]), `nurel: integrate ${repo.taskID}`)
})

test("a candidate must be the sanitized single-parent commit of the reviewed base", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const before = repo.checkout()
  const stacked = repo.commit(repo.commit(base.commit, { "src/a.js": "1\n" }).commit, { "src/b.js": "2\n" })
  const divergent = repo.commit(repo.git(["rev-parse", "HEAD~1"]), { "src/c.js": "3\n" })
  const candidate = repo.commit(base.commit, { "src/d.js": "4\n" })
  const merge = { commit: repo.git(["commit-tree", candidate.tree, "-p", base.commit, "-p", divergent.commit, "-m", "merge"]), tree: candidate.tree }
  for (const wrong of [stacked, divergent, merge, { commit: candidate.commit, tree: base.tree }]) {
    const result = await integrate(repo.store, request(repo, wrong, base))
    assert.equal(result.outcome, "not-fast-forward", JSON.stringify(wrong))
  }
  assert.deepEqual(repo.checkout(), before)
  assert.equal(await openIntegration(repo.store), undefined)
})

test("reserved state and escaping symlinks are refused before any tree change; contained links merge", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const before = repo.checkout()
  const unsafe = [
    { ".Nurel/team/tasks/forged.json": "{}\n" },
    { ".OpenCode/plugin/evil.js": "export default async () => ({})\n" },
    { "src/state": { symlink: "../.nurel" } },
    { "src/out": { symlink: "../../outside" } },
    { "src/absolute": { symlink: "/etc/passwd" } },
    // Lexically src/x, but src/up is itself a link to the root, so it really leaves.
    { "src/up": { symlink: ".." }, "src/b": { symlink: "up/../x" } },
    // The same chain spelled in another case: APFS resolves ALIAS through the alias link.
    { "a/b/alias": { symlink: "../.." }, "c": { symlink: "a/b/ALIAS/../x" } },
    { "a/b/alias": { symlink: "../.." }, "c": { symlink: "A/B/ALIAS/../x" } },
  ]
  for (const changes of unsafe) {
    const result = await integrate(repo.store, request(repo, repo.commit(base.commit, changes), base))
    assert.equal(result.outcome, "unsafe", JSON.stringify(changes))
  }
  assert.deepEqual(repo.checkout(), before)
  // An untracked symlink already in the checkout counts as a link on the way too.
  const outside = await mkdtemp(path.join(tmpdir(), "nurel-outside-"))
  removeLast(t, outside)
  await symlink(outside, path.join(repo.directory, "vendor"))
  assert.equal((await integrate(repo.store, request(repo, repo.commit(base.commit, { "c": { symlink: "vendor/x" } }), base))).outcome, "unsafe")
  await rm(path.join(repo.directory, "vendor"))
  const contained = repo.commit(base.commit, { "src/alias.js": { symlink: "app.js" }, "docs/app.js": { symlink: "../src/app.js" } })
  assert.equal((await integrate(repo.store, request(repo, contained, base))).outcome, "merged")
  assert.equal(await readFile(path.join(repo.directory, "docs/app.js"), "utf8"), "export const app = 2\n")
})

test("checkout refusals change nothing and close their intent: wrong branch, moved target, the candidate's own paths", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n", "src/new.js": "new\n" })
  const attempt = async (expected) => {
    const result = await integrate(repo.store, request(repo, candidate, base))
    assert.equal(result.outcome, expected)
    assert.equal(await openIntegration(repo.store), undefined)
    assert.deepEqual([(await final(repo, result)).phase, (await final(repo, result)).outcome], ["aborted", expected])
    return result
  }
  repo.git(["checkout", "-q", "-b", "side"])
  await attempt("wrong-branch")
  repo.git(["checkout", "-q", "--detach", "main"])
  await attempt("wrong-branch")
  repo.git(["checkout", "-q", "main"])
  assert.equal((await integrate(repo.store, request(repo, candidate, { commit: repo.git(["rev-parse", "HEAD~1"]), tree: repo.git(["rev-parse", "HEAD~1^{tree}"]) }))).outcome, "not-fast-forward")
  repo.git(["commit", "-q", "--allow-empty", "-m", "user moved main"])
  await attempt("moved")
  repo.git(["reset", "-q", "--hard", base.commit])
  // An uncommitted change to a file the candidate also changes, unstaged or staged.
  await writeFile(path.join(repo.directory, "src/app.js"), "unsaved edit\n")
  assert.match((await attempt("dirty")).detail, /^src\/app\.js has uncommitted changes in the main checkout, and this task changes it too/)
  repo.git(["add", "src/app.js"])
  assert.match((await attempt("dirty")).detail, /^src\/app\.js has uncommitted changes/)
  assert.equal(await readFile(path.join(repo.directory, "src/app.js"), "utf8"), "unsaved edit\n")
  repo.git(["reset", "-q", "--hard", base.commit])
  // An untracked file where the candidate adds one.
  await writeFile(path.join(repo.directory, "src/new.js"), "mine\n")
  const before = repo.checkout()
  assert.match((await attempt("dirty")).detail, /^This task adds src\/new\.js, which exists untracked in the main checkout and would be overwritten/)
  assert.deepEqual(repo.checkout(), before)
  assert.equal(await readFile(path.join(repo.directory, "src/new.js"), "utf8"), "mine\n", "an untracked file in the way is never overwritten")
})

test("uncommitted work on paths the candidate leaves alone stays exactly as it was while the candidate merges, as git's fast-forward does", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n", "src/new.js": "new\n" })
  const staged = "staged by the user\n"
  const unstaged = "unsaved edit\nwith no newline at the end"
  await writeFile(path.join(repo.directory, "README.md"), staged)
  repo.git(["add", "README.md"])
  await writeFile(path.join(repo.directory, "README.md"), unstaged)
  await writeFile(path.join(repo.directory, "notes.txt"), "untracked scratch\n")
  await writeFile(path.join(repo.directory, "package.json"), "{}\n")
  repo.git(["add", "package.json"])
  const result = await integrate(repo.store, request(repo, candidate, base))
  assert.equal(result.outcome, "merged", result.detail)
  assert.equal(repo.git(["rev-parse", "refs/heads/main"]), candidate.commit, "the target branch advanced")
  assert.equal(repo.git(["rev-parse", "HEAD"]), candidate.commit, "and HEAD with it")
  assert.equal(await readFile(path.join(repo.directory, "src/app.js"), "utf8"), "export const app = 3\n", "the merged files appear")
  assert.equal(await readFile(path.join(repo.directory, "src/new.js"), "utf8"), "new\n")
  assert.equal(await readFile(path.join(repo.directory, "README.md"), "utf8"), unstaged, "the unstaged edit survives byte for byte")
  assert.equal(repo.git(["show", ":README.md"]), staged.trimEnd(), "the staged entry survives")
  assert.equal(repo.git(["show", ":package.json"]), "{}", "a staged new file survives")
  assert.equal(await readFile(path.join(repo.directory, "notes.txt"), "utf8"), "untracked scratch\n")
  assert.equal(repo.git(["status", "--porcelain", "--untracked-files=all"]), "MM README.md\nA  package.json\n?? notes.txt")
})

test("integration closes tool admission atomically and drains running calls, or aborts busy", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
  const before = repo.checkout()
  const bash = await claimTool(repo.store, { sessionID: "ses_main", callID: "call_bash", tool: "bash" })
  assert.equal(bash.claimed, true)
  const busy = await integrate(repo.store, request(repo, candidate, base), { drainMs: 150 })
  assert.equal(busy.outcome, "busy")
  assert.match(busy.detail, /bash \(ses_main, started \d+s ago; the merge goes ahead once it finishes\)/)
  assert.deepEqual(repo.checkout(), before)
  assert.equal(await openIntegration(repo.store), undefined)
  let refused
  const merged = await integrate(repo.store, request(repo, candidate, base), {
    drainMs: 5000,
    afterPhase: async (phase) => {
      if (phase !== "draining") return
      refused = await claimTool(repo.store, { sessionID: "ses_review", callID: "call_read", tool: "read" })
      setTimeout(() => releaseTool(repo.store, bash.token), 100)
    },
  })
  assert.equal(refused.intent?.phase, "draining", "a call arriving while draining is not admitted")
  assert.equal(merged.outcome, "merged")
  assert.equal((await claimTool(repo.store, { sessionID: "ses_review", callID: "call_read", tool: "read" })).claimed, true)
})

test("each claim is its own execution: the same call identity in two processes never shares or releases a claim", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
  const older = await claimTool(repo.store, { sessionID: "ses_main", callID: "call_1", tool: "bash" })
  const newer = await claimTool(repo.store, { sessionID: "ses_main", callID: "call_1", tool: "bash" })
  assert.notEqual(older.token, newer.token)
  await releaseTool(repo.store, older.token)
  await releaseTool(repo.store, older.token)
  assert.equal((await integrate(repo.store, request(repo, candidate, base), { drainMs: 150 })).outcome, "busy", "the newer execution still holds its claim")
  await releaseTool(repo.store, newer.token)
  assert.equal((await integrate(repo.store, request(repo, candidate, base))).outcome, "merged")
})

test("a damaged claim fails closed: integration refuses before opening an intent and keeps the record", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const before = repo.checkout()
  const claim = await claimTool(repo.store, { sessionID: "ses_main", callID: "call_1", tool: "bash" })
  const claims = repo.store.records("integrations/claims")
  await repo.store.withStoreLock(async () => claims.write(`${claim.token}.json`, { ...await claims.read(`${claim.token}.json`), pid: "damaged" }))
  await assert.rejects(integrate(repo.store, request(repo, repo.commit(base.commit, { "src/app.js": "3\n" }), base)), /Damaged tool claim/)
  assert.equal(await openIntegration(repo.store), undefined)
  assert.deepEqual(repo.checkout(), before)
  assert.equal((await claims.read(`${claim.token}.json`)).pid, "damaged")
})

test("a claim left by a crashed process does not block integration", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  execFileSync(process.execPath, ["--input-type=module", "-e", `const api = await import(${JSON.stringify(moduleURL)}); const { teamStore } = await import(${JSON.stringify(storeURL)}); await api.claimTool(await teamStore(process.argv[1]), { sessionID: "ses_gone", callID: "call_1", tool: "bash" })`, repo.directory])
  const result = await integrate(repo.store, request(repo, repo.commit(base.commit, { "src/app.js": "3\n" }), base), { drainMs: 1000 })
  assert.equal(result.outcome, "merged")
  assert.deepEqual(await repo.store.records("integrations/claims").list(), [], "the dead claim was pruned")
})

test("a merge reclaims only claims whose tools verifiably stopped, and names every claim it still waits for", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
  const claimed = (callID, tool) => claimTool(repo.store, { sessionID: "ses_main", callID, tool })
  const interrupted = await claimed("call_interrupted", "edit")
  interruptExecution(interrupted.token)
  const running = await claimed("call_running", "write")
  execFileSync(process.execPath, ["--input-type=module", "-e", `const api = await import(${JSON.stringify(moduleURL)}); const { teamStore } = await import(${JSON.stringify(storeURL)}); await api.claimTool(await teamStore(process.argv[1]), { sessionID: "ses_gone", callID: "call_1", tool: "bash" })`, repo.directory])
  // A live NurelCode process's claim is that process's to judge.
  const holder = spawn(process.execPath, ["--input-type=module", "-e", `const api = await import(${JSON.stringify(moduleURL)}); const { teamStore } = await import(${JSON.stringify(storeURL)}); await api.claimTool(await teamStore(process.argv[1]), { sessionID: "ses_other", callID: "call_1", tool: "edit" }); process.stdout.write("claimed\\n"); process.stdin.resume()`, repo.directory], { stdio: ["pipe", "pipe", "inherit"] })
  t.after(() => holder.kill())
  await once(holder.stdout, "data")
  const busy = await integrate(repo.store, request(repo, candidate, base), { drainMs: 300 })
  assert.equal(busy.outcome, "busy")
  assert.deepEqual([...busy.detail.matchAll(/([a-z_]+) \((ses_[a-z]+), started/g)].map((match) => `${match[1]} ${match[2]}`).sort(), ["edit ses_main", "edit ses_other", "write ses_main"])
  assert.match(busy.detail, /edit \(ses_main, started \d+s ago, interrupted \d+s ago: an interrupted edit may still be running; its claim frees when it finishes, or when NurelCode restarts \(\/restart keeps the session\)\)/)
  assert.match(busy.detail, new RegExp(`edit \\(ses_other, started \\d+s ago in NurelCode process ${holder.pid}; released once that tool finishes or that process exits\\)`))
  assert.match(busy.detail, /write \(ses_main, started \d+s ago; the merge goes ahead once it finishes\)/)
  const records = repo.store.records("integrations/claims")
  const kept = await Promise.all((await records.list()).map((name) => records.read(name))).then((claims) => claims.map((claim) => `${claim.sessionID} ${claim.callID}`))
  assert.deepEqual(kept.sort(), ["ses_main call_interrupted", "ses_main call_running", "ses_other call_1"], "only the exited process's claim was reclaimed")
  assert.ok((await readTeamLog(repo.store.directory)).some((entry) => /^Released the main-tree claim of bash \(ses_gone\): NurelCode process \d+, which held it, has exited$/.test(entry.detail ?? "")))
  await releaseTool(repo.store, interrupted.token)
  await releaseTool(repo.store, running.token)
  holder.kill()
  await once(holder, "exit")
  assert.equal((await integrate(repo.store, request(repo, candidate, base), { drainMs: 1000 })).outcome, "merged")
  assert.deepEqual(await records.list(), [])
})

test("a claim recorded under this process's pid that this process does not hold (a reused pid) is stale", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  await repo.store.withStoreLock(() => repo.store.records("integrations/claims").write("0".repeat(32) + ".json", { version: 1, token: "0".repeat(32), pid: process.pid, sessionID: "ses_old", callID: "call_old", tool: "bash", at: Date.now() }))
  const result = await integrate(repo.store, request(repo, repo.commit(base.commit, { "src/app.js": "3\n" }), base), { drainMs: 1000 })
  assert.equal(result.outcome, "merged")
})

// A thrown hook ends integrate like a crash: the intent stays as written and the
// integration lock is free, exactly as after the owning process died.
async function crashAfter(repo, phase, candidate, base) {
  await assert.rejects(integrate(repo.store, request(repo, candidate, base), { afterPhase: (current) => { if (current === phase) throw new Error("crash") } }), /crash/)
  assert.equal((await openIntegration(repo.store)).phase, phase)
}

test("recovery decides from the repository: a crash before files changed aborts, after them it finishes", async (t) => {
  for (const [phase, expected] of [["intent", "aborted"], ["tree-updated", "merged"], ["ref-updated", "merged"]]) {
    const repo = await repository(t)
    const base = repo.head()
    const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
    await crashAfter(repo, phase, candidate, base)
    const claim = await claimTool(repo.store, { sessionID: "ses_main", callID: `call_${phase}`, tool: "read" })
    assert.equal(claim.intent?.phase, phase, "tools stay gated until recovery")
    const recovered = await recoverIntegration(repo.store)
    assert.equal(recovered.outcome, expected, phase)
    const at = expected === "merged" ? candidate : base
    assert.deepEqual(repo.checkout(), { ref: at.commit, index: at.tree, status: "" }, phase)
    assert.equal(await openIntegration(repo.store), undefined)
    assert.equal((await repo.store.records("integrations").read(`${recovered.intentID}.json`)).phase, expected === "merged" ? "done" : "aborted")
  }
  // The files were updated but the crash came before the phase record: still finished.
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
  await crashAfter(repo, "intent", candidate, base)
  repo.git(["read-tree", "-m", "-u", base.commit, candidate.commit])
  assert.equal((await recoverIntegration(repo.store)).outcome, "merged")
  assert.deepEqual(repo.checkout(), { ref: candidate.commit, index: candidate.tree, status: "" })
})

test("a target moved between the files and the ref becomes unknown; nothing is rolled back or overwritten", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
  const elsewhere = repo.commit(base.commit, { "src/other.js": "other\n" })
  const result = await integrate(repo.store, request(repo, candidate, base), { afterPhase: (phase) => { if (phase === "tree-updated") repo.git(["update-ref", "refs/heads/main", elsewhere.commit]) } })
  assert.equal(result.outcome, "unknown")
  assert.match(result.detail, /could not be advanced/)
  assert.equal(repo.git(["rev-parse", "refs/heads/main"]), elsewhere.commit, "the external move is untouched")
  assert.equal(await readFile(path.join(repo.directory, "src/app.js"), "utf8"), "export const app = 3\n", "the candidate files stay in place")
  assert.equal((await openIntegration(repo.store)).phase, "unknown")
  assert.equal((await claimTool(repo.store, { sessionID: "ses_main", callID: "call_1", tool: "edit" })).intent?.phase, "unknown")
  const next = repo.commit(elsewhere.commit, { "src/next.js": "next\n" })
  const refused = await integrate(repo.store, request(repo, next, elsewhere))
  assert.deepEqual([refused.outcome, refused.intentID], ["unknown", result.intentID])
  assert.match(refused.detail, /nurelcode team reconcile/)
  // Once the user puts the branch back on the base, only an explicit reconcile finishes it.
  repo.git(["update-ref", "refs/heads/main", base.commit])
  assert.equal((await recoverIntegration(repo.store)).outcome, "unknown", "implicit recovery never re-examines unknown")
  assert.equal((await claimTool(repo.store, { sessionID: "ses_main", callID: "call_2", tool: "edit" })).intent?.phase, "unknown")
  assert.equal((await recoverIntegration(repo.store, { explicit: true })).outcome, "merged")
  assert.deepEqual(repo.checkout(), { ref: candidate.commit, index: candidate.tree, status: "" })
})

test("a checkout that changes after the ref advanced is unknown, never reported merged", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
  const result = await integrate(repo.store, request(repo, candidate, base), { afterPhase: async (phase) => { if (phase === "ref-updated") await writeFile(path.join(repo.directory, "src/app.js"), "edited outside OpenCode\n") } })
  assert.equal(result.outcome, "unknown")
  assert.match(result.detail, /no longer matches the candidate/)
  assert.equal(await readFile(path.join(repo.directory, "src/app.js"), "utf8"), "edited outside OpenCode\n")
})

test("a user edit after the files changed makes recovery unknown, and only the user can resolve it", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
  await crashAfter(repo, "tree-updated", candidate, base)
  await writeFile(path.join(repo.directory, "src/app.js"), "edited in an editor\n")
  const recovered = await recoverIntegration(repo.store)
  assert.equal(recovered.outcome, "unknown")
  assert.match(recovered.detail, /modified files on the candidate's paths/)
  assert.equal(await readFile(path.join(repo.directory, "src/app.js"), "utf8"), "edited in an editor\n")
  assert.equal(repo.git(["rev-parse", "refs/heads/main"]), base.commit)
  await assert.rejects(resolveIntegration(repo.store, "int-" + "0".repeat(32)), /not the open integration/)
  const before = repo.checkout()
  const resolved = await resolveIntegration(repo.store, recovered.intentID)
  assert.equal(resolved.outcome, "resolved")
  assert.deepEqual(repo.checkout(), before, "resolving never changes git state")
  assert.equal(await openIntegration(repo.store), undefined)
  assert.equal((await repo.store.records("integrations").read(`${recovered.intentID}.json`)).phase, "resolved")
})

test("an active integration cannot be resolved, and a damaged record fails closed until set aside", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
  await crashAfter(repo, "intent", candidate, base)
  await assert.rejects(resolveIntegration(repo.store, (await openIntegration(repo.store)).id), /only an unknown integration/)
  await assert.rejects(resolveIntegration(repo.store, "damaged"), /not damaged/)
  await repo.store.withStoreLock(() => repo.store.records("integrations").write("current.json", { version: 1, intent: { version: 1, id: "nonsense" } }))
  for (const operation of [() => openIntegration(repo.store), () => recoverIntegration(repo.store), () => claimTool(repo.store, { sessionID: "ses_main", callID: "call_1", tool: "read" }), () => integrate(repo.store, request(repo, candidate, base))])
    await assert.rejects(operation(), /Damaged integration record/)
  assert.equal((await resolveIntegration(repo.store, "damaged")).outcome, "resolved")
  assert.equal(await openIntegration(repo.store), undefined)
  assert.equal((await integrate(repo.store, request(repo, candidate, base))).outcome, "merged")
})

test("a leftover is recovered before the next integration starts", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const first = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
  await crashAfter(repo, "tree-updated", first, base)
  const second = repo.commit(first.commit, { "src/second.js": "second\n" })
  const result = await integrate(repo.store, request(repo, second, first))
  assert.equal(result.outcome, "merged")
  assert.deepEqual(repo.checkout(), { ref: second.commit, index: second.tree, status: "" })
})

test("a crash while draining aborts without inspecting files, even while another process's tool keeps running", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
  const holder = spawn(process.execPath, ["--input-type=module", "-e", `const api = await import(${JSON.stringify(moduleURL)}); const { teamStore } = await import(${JSON.stringify(storeURL)}); await api.claimTool(await teamStore(process.argv[1]), { sessionID: "ses_review", callID: "call_bash", tool: "bash" }); process.stdout.write("ready"); setInterval(() => {}, 1000)`, repo.directory])
  t.after(() => holder.kill("SIGKILL"))
  await new Promise((resolve, reject) => { holder.stdout.once("data", resolve); holder.once("exit", reject) })
  const crash = `const api = await import(${JSON.stringify(moduleURL)}); const { teamStore } = await import(${JSON.stringify(storeURL)}); await api.integrate(await teamStore(process.argv[1]), JSON.parse(process.argv[2]), { afterPhase: (phase) => { if (phase === "draining") process.exit(9) } })`
  assert.throws(() => execFileSync(process.execPath, ["--input-type=module", "-e", crash, repo.directory, JSON.stringify(request(repo, candidate, base))], { stdio: "pipe" }), (error) => error.status === 9)
  assert.equal((await openIntegration(repo.store)).phase, "draining")
  // The other process's Bash is still changing files: that is not integration damage.
  await writeFile(path.join(repo.directory, "README.md"), "bash output\n")
  const recovered = await recoverIntegration(repo.store, { drainMs: 100 })
  assert.equal(recovered.outcome, "aborted")
  assert.equal(await openIntegration(repo.store), undefined)
  assert.equal((await repo.store.records("integrations/claims").list()).length, 1, "the live claim is untouched")
  assert.equal(await readFile(path.join(repo.directory, "README.md"), "utf8"), "bash output\n")
  assert.equal(repo.git(["rev-parse", "refs/heads/main"]), base.commit)
})

test("a leftover past draining waits for live claims before inspecting or changing anything", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
  await crashAfter(repo, "tree-updated", candidate, base)
  // Impossible through the gate (admission is closed while an intent is open), so the
  // claim is planted directly to prove recovery still refuses to act around it.
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"])
  t.after(() => holder.kill("SIGKILL"))
  await repo.store.withStoreLock(() => repo.store.records("integrations/claims").write("1".repeat(32) + ".json", { version: 1, token: "1".repeat(32), pid: holder.pid, sessionID: "ses_review", callID: "call_bash", tool: "bash", at: Date.now() }))
  const waiting = await recoverIntegration(repo.store, { drainMs: 150 })
  assert.equal(waiting.outcome, "busy")
  assert.equal((await openIntegration(repo.store)).phase, "tree-updated")
  assert.equal(repo.git(["rev-parse", "refs/heads/main"]), base.commit, "no ref change while a claim is live")
  holder.kill("SIGKILL")
  await new Promise((resolve) => holder.once("exit", resolve))
  assert.equal((await recoverIntegration(repo.store, { drainMs: 1000 })).outcome, "merged")
})

test("files hidden by assume-unchanged or skip-worktree never pass as clean", async (t) => {
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
    // A hidden edit after the files changed: recovery must not advance the ref.
    const repo = await repository(t)
    const base = repo.head()
    const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
    await crashAfter(repo, "tree-updated", candidate, base)
    repo.git(["update-index", flag, "src/app.js"])
    await writeFile(path.join(repo.directory, "src/app.js"), "hidden edit\n")
    const recovered = await recoverIntegration(repo.store)
    assert.equal(recovered.outcome, "unknown", flag)
    assert.match(recovered.detail, /assume-unchanged or skip-worktree/)
    assert.equal(repo.git(["rev-parse", "refs/heads/main"]), base.commit, flag)
    // The same flag before an integration refuses it up front.
    const fresh = await repository(t)
    const start = fresh.head()
    fresh.git(["update-index", flag, "README.md"])
    const refused = await integrate(fresh.store, request(fresh, fresh.commit(start.commit, { "src/app.js": "3\n" }), start))
    assert.equal(refused.outcome, "dirty", flag)
    assert.match(refused.detail, /assume-unchanged or skip-worktree/)
    assert.equal(fresh.git(["rev-parse", "refs/heads/main"]), start.commit)
  }
  // And after the ref advanced, a hidden edit is unknown, never merged.
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
  const result = await integrate(repo.store, request(repo, candidate, base), { afterPhase: async (phase) => {
    if (phase !== "ref-updated") return
    repo.git(["update-index", "--assume-unchanged", "src/app.js"])
    await writeFile(path.join(repo.directory, "src/app.js"), "hidden edit\n")
  } })
  assert.equal(result.outcome, "unknown")
})

test("a loosened stat cache in the shared repo config never loses a hidden edit on a path the candidate leaves alone", async (t) => {
  // A same-size edit with its mtime restored is invisible to git under checkStat=minimal
  // and trustctime=false; integration still sees the file as modified by its ctime.
  // (Within the same second only a content hash could tell; Bash already has that power.)
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
  repo.git(["config", "core.checkStat", "minimal"])
  repo.git(["config", "core.trustctime", "false"])
  const { utimes } = await import("node:fs/promises")
  const file = path.join(repo.directory, "README.md")
  // An old mtime recorded in a newer index: the entry is not racily clean.
  const old = new Date(Date.now() - 3600000)
  await utimes(file, old, old)
  repo.git(["update-index", "--refresh"])
  // ctime cannot be restored; a later edit leaves it seconds newer than the index entry.
  await new Promise((resolve) => setTimeout(resolve, 1100))
  await writeFile(file, "FIXTURE\n")
  await utimes(file, old, old)
  assert.equal(repo.git(["status", "--porcelain"]), "", "git itself is fooled under this config")
  // The edit is on a path the candidate leaves alone, so it merges and the edit survives.
  const merged = await integrate(repo.store, request(repo, candidate, base))
  assert.equal(merged.outcome, "merged")
  assert.equal(await readFile(file, "utf8"), "FIXTURE\n", "the hidden edit survives")
  assert.equal(repo.git(["rev-parse", "refs/heads/main"]), candidate.commit)
})

test("a file the candidate replaces is compared by content, so even a same-second hidden edit is never overwritten", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
  repo.git(["config", "core.checkStat", "minimal"])
  repo.git(["config", "core.trustctime", "false"])
  const { utimes } = await import("node:fs/promises")
  const file = path.join(repo.directory, "src/app.js")
  const old = new Date(Date.now() - 3600000)
  await utimes(file, old, old)
  repo.git(["update-index", "--refresh"])
  await writeFile(file, "export const app = 9\n")
  await utimes(file, old, old)
  // Within one second even exact stat settings are fooled; under load the edit can land a
  // second later, and the outcome must be the same either way.
  const refused = await integrate(repo.store, request(repo, candidate, base))
  assert.equal(refused.outcome, "dirty")
  assert.equal(await readFile(file, "utf8"), "export const app = 9\n", "the hidden edit survives")
  assert.equal(repo.git(["rev-parse", "refs/heads/main"]), base.commit)
})

test("recovery proves the candidate's files by content before finishing, so a stat-hidden edit becomes unknown", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
  await crashAfter(repo, "tree-updated", candidate, base)
  repo.git(["config", "core.checkStat", "minimal"])
  repo.git(["config", "core.trustctime", "false"])
  const { utimes } = await import("node:fs/promises")
  const file = path.join(repo.directory, "src/app.js")
  const old = new Date(Date.now() - 3600000)
  await utimes(file, old, old)
  repo.git(["update-index", "--refresh"])
  await writeFile(file, "export const app = 7\n")
  await utimes(file, old, old)
  const recovered = await recoverIntegration(repo.store)
  assert.equal(recovered.outcome, "unknown")
  // Under load the edit may land a second later, when stat alone already sees it.
  assert.match(recovered.detail, /src\/app\.js differs by content|modified files/)
  assert.equal(repo.git(["rev-parse", "refs/heads/main"]), base.commit, "the ref is not advanced over unproven files")
  assert.equal(await readFile(file, "utf8"), "export const app = 7\n")
})

test("a merge whose step never settles is stopped by its watchdog while draining; its lock frees and the stalled step changes nothing when it wakes", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
  const before = repo.checkout()
  const stalled = Promise.withResolvers()
  const started = Date.now()
  const stopped = await integrate(repo.store, request(repo, candidate, base), { watchdogMs: 1000, verify: () => stalled.promise })
  assert.ok(Date.now() - started < 5000, "stopped at its bound")
  assert.equal(stopped.outcome, "aborted")
  assert.match(stopped.detail, /^The merge did not finish within 1s \(stalled while draining\); its watchdog stopped it and released the merge lock; nothing was changed$/)
  assert.equal(await openIntegration(repo.store), undefined)
  assert.equal((await final(repo, stopped)).outcome, "aborted")
  const read = await claimTool(repo.store, { sessionID: "ses_main", callID: "call_read", tool: "read" })
  assert.equal(read.claimed, true, "tools are admitted again")
  await releaseTool(repo.store, read.token)
  // The stalled step wakes into a stopped merge: it never moves an intent or touches git.
  stalled.resolve()
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.deepEqual(repo.checkout(), before)
  assert.equal((await integrate(repo.store, request(repo, candidate, base))).outcome, "merged", "the merge lock was released")
})

test("team records locked by a critical section that never settles stop a draining merge within its bound; tools go on once the records can be used", async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "export const app = 3\n" })
  const before = repo.checkout()
  const held = Promise.withResolvers()
  const hold = { done: undefined }
  const started = Date.now()
  const stopped = await integrate(repo.store, request(repo, candidate, base), {
    watchdogMs: 1000,
    afterPhase: async (phase) => {
      if (phase !== "draining") return
      const entered = Promise.withResolvers()
      hold.done = repo.store.withStoreLock(() => { entered.resolve(); return held.promise }, { operation: "stuck section" })
      await entered.promise
    },
  })
  assert.ok(Date.now() - started < 10000, "stopped within its bound and the watchdog's wait for the records")
  assert.equal(stopped.outcome, "aborted")
  assert.match(stopped.detail, /^The merge did not finish within 1s; its watchdog stopped it and released the merge lock; its intent could not be closed \(Timed out waiting for store\.lock, held by another operation of this NurelCode process since \S+ \(stuck section, queue \S+\)\) and is recovered by the next tool or merge$/)
  // The merge lock is free even while the records stay locked.
  assert.equal((await recoverIntegration(repo.store, { timeoutMs: 0 }).catch((error) => error)).lockFile, path.join(repo.store.directory, "locks", "store.lock"))
  held.resolve()
  await hold.done
  // The draining intent outlived its deadline: the next tool admission closes it and runs.
  const read = await claimTool(repo.store, { sessionID: "ses_main", callID: "call_read", tool: "read" })
  assert.equal(read.claimed, true)
  assert.equal(await openIntegration(repo.store), undefined)
  assert.match((await final(repo, stopped)).detail, /^Stopped after draining for \d+s, past its deadline \S+: the merge stalled before changing anything; nothing was changed$/)
  await releaseTool(repo.store, read.token)
  assert.deepEqual(repo.checkout(), before)
})

for (const change of ["branch", "file"]) test(`a concurrent ${change} change after checkout holds the ref at the reviewed base`, async (t) => {
  const repo = await repository(t)
  const base = repo.head()
  const candidate = repo.commit(base.commit, { "src/app.js": "candidate\n" })
  const file = path.join(repo.directory, "src/app.js")
  const result = await integrate(repo.store, request(repo, candidate, base), {
    async afterPhase(phase) {
      if (phase !== "tree-updated") return
      if (change === "branch") return repo.git(["switch", "-c", "other"])
      await writeFile(file, "user edit\n")
    },
  })
  assert.equal(result.outcome, "unknown")
  assert.equal(repo.git(["rev-parse", "refs/heads/main"]), base.commit)
  assert.equal(repo.git(["branch", "--show-current"]), change === "branch" ? "other" : "main")
  assert.equal(await readFile(file, "utf8"), change === "file" ? "user edit\n" : "candidate\n")
  assert.equal((await recoverIntegration(repo.store)).outcome, "unknown")
})
