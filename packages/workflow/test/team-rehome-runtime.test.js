import { test } from "node:test"
import assert from "node:assert/strict"
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { setTimeout } from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { cli, runtimeEnv, transcript } from "../src/engine/index.js"
import { privateEnvironment } from "../src/privacy.js"
import { createTaskRunner } from "../src/team-runner.js"
import { createReviewExecution } from "../src/team-review-execution.js"
import { teamStore, rehomeTeam } from "../src/team-store.js"
import { runGit } from "../src/team-worktree.js"
import { freePort } from "../src/serve-checkout.js"
import { prepareMovedLaunch, relocateBeforeLaunch, takeMoveNote } from "../src/team-relocation.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { teamRegistry } from "./fixtures/team-registry.js"

const executable = process.env.NURELCODE_TEST_OPENCODE
// The SDK of the runtime under test, which drives its server: test/run.js names it for a runtime
// installed as a package. A runtime binary named on its own has none to drive it with.
const sdk = process.env.NURELCODE_TEST_PLUGIN_MODULES
const skip = !executable || (!sdk && "needs the runtime's SDK in NURELCODE_TEST_PLUGIN_MODULES: name a runtime installed as a package (node_modules/.bin/opencode)")

test("installed runtime: stopped coder with compacted history resumes after a normal restart", { skip, timeout: 600000 }, (t) => verifyCoderMove(t, false))
test("installed runtime: stopped coder with compacted history resumes after a project rename", { skip, timeout: 600000 }, (t) => verifyCoderMove(t, true))
test("installed runtime: admitted exact reviewer resumes after a normal restart", { skip, timeout: 600000 }, (t) => verifyCoderMove(t, false, true))
test("installed runtime: admitted exact reviewer resumes after a project rename", { skip, timeout: 600000 }, (t) => verifyCoderMove(t, true, true))
test("installed runtime: moved coder is refused before dispatch and a fresh main carries its retained edit through cancel and continue_from", { skip, timeout: 600000 }, (t) => verifyCoderMove(t, true, false, true))
test("installed runtime: moved reviewer is refused before dispatch and a fresh main completes a fresh review of the same candidate", { skip, timeout: 600000 }, (t) => verifyCoderMove(t, true, true, true))

async function verifyCoderMove(t, move, review = false, recover = false) {
  await withRuntimeFixture({ name: review ? "team-rehome-reviewer" : "team-rehome-coder", runtime: executable, timeout: 180000, signal: t.signal, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    const requests = []
    const phase = { moved: false, action: "start", root: { start: 0, stop: 0, resume: 0, cancel: 0, carry: 0, freshReview: 0 }, reviewReplies: 0, taskID: undefined }
    const scripts = {
      2: [["read", { filePath: "src/api/account.js" }], ["write", { filePath: "src/api/account.js", content: "export const account = 2\n" }],
        ...(review ? [["workflow_task_commit", { message: "feat: set the owned account to 2" }], ["workflow_review_request", { reviewer: "code-review" }]] : [])],
      1: [["read", { filePath: "src/api/account.js" }], ["workflow_review_diff", {}], ["workflow_review_diff", { path: "src/api/account.js" }]],
    }
    const endpoint = createServer(async (request, response) => {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      if (request.method === "GET" && request.url === "/slots")
        return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([0, 1, 2].map((id) => ({ id, is_processing: false }))))
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end()
      const body = JSON.parse(Buffer.concat(chunks).toString())
      const summary = request.headers["x-nurel-fixture-agent"] === transcript.summaryAgent
      const sessionID = request.headers["x-nurel-fixture-session"]
      requests.push({ body, summary, moved: phase.moved, sessionID })
      await appendFile(path.join(directory, "rehome-provider-requests.jsonl"), `${JSON.stringify(requests.at(-1))}\n`)
      response.writeHead(200, { "content-type": "text/event-stream" })
      const coder = requests.filter((row) => !row.summary && row.body.id_slot === 2)
      const reviewer = requests.filter((row) => !row.summary && row.body.id_slot === 1 && row.sessionID === sessionID)
      const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${name}_${requests.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
      // Stop only after a real stored tool result and a real Native compaction. The pending
      // HTTP response is cancelled by the broker's normal shutdown, never by a fake SDK.
      if (!summary && !phase.moved && (review ? body.id_slot === 1 && reviewer.length > 3 : body.id_slot === 2 && coder.length > 2)) return response.flushHeaders()
      const step = scripts[body.id_slot]?.[(body.id_slot === 2 ? coder.length : reviewer.length) - 1]
      const delta = summary ? { content: "The coder read src/api/account.js. Continue its original assignment after resuming." }
        : body.id_slot === 0 && phase.root[phase.action]++ === 0 ? phase.action === "cancel" ? call("workflow_task_cancel", { task_id: phase.taskID })
          : phase.action === "carry" ? call("workflow_task_start", { agent: "glm-coder", title: "Continue moved work", prompt: "Continue the retained account = 2 edit in this fresh task.", paths: ["src/api/**"], continue_from: phase.taskID })
            : phase.action === "freshReview" ? call("workflow_task_review", { task_id: phase.taskID, reviewer: "code-review" })
            : call("probe_rehome", { action: phase.action })
          : step ? call(step[0], step[1])
            : body.id_slot === 1 && phase.moved && phase.reviewReplies++ === 0 ? call("workflow_review_verdict", { approved: true, findings: "The owned candidate exports account = 2 and matches the assignment." })
              : { content: phase.moved ? "Resumed the original owned session." : "Fixture coordinator idle." }
      const compact = body.id_slot === 2 && delta.tool_calls?.[0]?.function.name === "read"
      response.end(`data: ${JSON.stringify({ id: `rehome-${requests.length}`, choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: compact ? 62000 : 100, completion_tokens: 20, total_tokens: compact ? 62020 : 120 } })}\n\ndata: [DONE]\n\n`)
    })
    await new Promise((resolve) => endpoint.listen(0, "127.0.0.1", resolve))
    t.after(() => { endpoint.closeAllConnections(); return new Promise((resolve) => endpoint.close(resolve)) })
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/src/api"])
      await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    await runGit(project, ["init", "-q", "-b", "main"])
    await writeFile(path.join(project, "src/api/account.js"), "export const account = 1\n")
    await runGit(project, ["add", "src"])
    await runGit(project, ["-c", "user.name=Relocation fixture", "-c", "user.email=fixture@invalid.example", "commit", "-qm", "fixture base"])
    const registry = teamRegistry()
    registry.providers.lan.baseURL = `http://127.0.0.1:${endpoint.address().port}/v1`
    Object.values(registry.providers.lan.models).forEach((model) => { model.context = 65536 })
    registry.team = { ...registry.team, merge: "manual" }
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    const environment = (workspace) => {
      const config = buildConfig(registry, filename, workspace)
      config.agent.title = { disable: true }
      config.agent.summary = { disable: true }
      config.agent.nurel.permission.probe_rehome = "allow"
      config.plugin.push([new URL("./fixtures/rehome-runtime-headers.js", import.meta.url).href, { workspace, evidence: directory, registry: filename, review }])
      return { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config), NURELCODE_BROWSER: "/nonexistent/rehome-browser-disabled" }
    }
    // Each server is stopped by the test (stop); its own deadline only guards against one left running,
    // inside the test's limit: a loaded machine took the 75 s it once had for the server's whole work.
    const serve = async (workspace) => {
      const stop = new AbortController()
      const listening = Promise.withResolvers()
      const output = { text: "" }
      const running = run(executable, cli.serve({ hostname: "127.0.0.1", port: await freePort() }), { cwd: workspace, env: environment(workspace) }, { name: phase.moved ? "after move" : "before move", timeout: 540000, stop: stop.signal, onStdout: (chunk) => {
        output.text += chunk
        const url = cli.listening(output.text)
        if (url) listening.resolve(url)
      } })
      void running.catch(listening.reject)
      t.after(async () => { stop.abort(); await running })
      const { createOpencodeClient } = await import(pathToFileURL(path.join(sdk, "@opencode-ai/sdk/dist/client.js")).href)
      return { client: createOpencodeClient({ baseUrl: await listening.promise }), stop: async () => {
        stop.abort()
        const result = await running
        assert.notEqual(result.signal, "SIGKILL", "the owned server stopped within its normal SIGTERM grace")
        return { code: result.code, signal: result.signal }
      } }
    }
    const before = await serve(project)
    const created = await before.client.session.create({ query: { directory: project }, body: { title: "Owned relocation coordinator" } })
    assert.equal(created.error, undefined)
    const coordinator = { sessionID: created.data.id, directory: project }
    const driving = { sessionID: coordinator.sessionID }
    const store = await teamStore(project)
    const drive = async (client, workspace, action) => {
      phase.action = action
      const response = await client.session.prompt({ path: { id: driving.sessionID }, query: { directory: workspace }, body: { agent: "nurel", parts: [{ type: "text", text: `REHOME_FIXTURE_${action}` }] } })
      if (action === "resume" && response.error) return { resumed: { started: false }, result: { error: response.error }, responseStatus: response.response?.status }
      assert.equal(response.error, undefined)
      const messages = await client.session.messages({ path: { id: driving.sessionID }, query: { directory: workspace } })
      assert.equal(messages.error, undefined)
      const name = action === "cancel" ? "workflow_task_cancel" : action === "carry" ? "workflow_task_start" : action === "freshReview" ? "workflow_task_review" : "probe_rehome"
      const part = messages.data.filter((message) => message.info.role === "assistant" && message.info.parentID === response.data?.info.parentID)
        .flatMap((message) => message.parts).find((part) => part.type === "tool" && part.tool === name)
      if (recover && action === "resume" && part?.state.status === "error") return { resumed: { started: false }, result: { error: part.state.error } }
      assert.equal(part?.state.status, "completed", part?.state.error ?? JSON.stringify(response.data))
      if (["cancel", "carry", "freshReview"].includes(action)) return JSON.parse(part.state.output.split("\n\n")[0])
      return JSON.parse(await readFile(path.join(directory, `rehome-${action}-result.json`), "utf8"))
    }
    const started = await drive(before.client, project, "start")
    await until(async () => requests.filter((row) => row.body.id_slot === (review ? 1 : 2) && !row.summary).length >= (review ? 4 : 3), t.signal)
    const task = await store.task(started.id)
    phase.taskID = task.id
    const edited = await readFile(path.join(task.worktree, "src/api/account.js"), "utf8")
    assert.equal(edited, "export const account = 2\n", "the real coder wrote useful work before shutdown")
    const reviewBefore = review ? await createReviewExecution(store).inspect(task.reviewID) : undefined
    const admitted = reviewBefore?.input ?? (await createTaskRunner(store).inspect(task.id)).admission
    const subject = { sessionID: reviewBefore?.review.sessionID ?? task.sessionID, directory: reviewBefore?.review.directory ?? task.worktree }
    assert.ok(admitted?.messageID, "the real coder or reviewer input is bound before shutdown")
    const original = await before.client.session.messages({ path: { id: subject.sessionID }, query: { directory: subject.directory } })
    assert.equal(original.error, undefined)
    const coderHistory = review ? await before.client.session.messages({ path: { id: task.sessionID }, query: { directory: task.worktree } }) : original
    assert.equal(coderHistory.error, undefined)
    assert.ok(coderHistory.data.some((message) => message.parts.some((part) => part.type === "compaction")), "real coder compaction precedes the move")
    if (review) {
      assert.equal(original.data.some((message) => message.parts.some((part) => part.type === "compaction")), false, "the exact reviewer keeps its uncompacted original evidence")
      assert.deepEqual(reviewBefore.review.candidate, task.candidate)
    }
    assert.ok(requests.some((row) => row.summary), "the summary reached the actual HTTP endpoint")
    assert.equal((await drive(before.client, project, "stop")).stopped, true)
    const stopped = await before.stop()
    const moved = move ? `${project}-moved` : project
    if (move) await rename(project, moved)
    phase.moved = true
    // Manual adoption cannot authorize moving a runtime session. Exercise the
    // fallback separately from the verified rename used by the resume cases.
    if (recover) await rehomeTeam(moved)
    const reopened = await teamStore(moved)
    const carried = await reopened.task(task.id)
    const reviewAfter = review ? await createReviewExecution(reopened).inspect(task.reviewID) : undefined
    assert.equal(carried.sessionID, task.sessionID)
    assert.equal(carried.worktree, path.join(moved, ".nurel/worktrees", task.id))
    const retained = await readFile(path.join(carried.worktree, "src/api/account.js"), "utf8")
    assert.equal(retained, edited, "the stopped coder's real edit stays in its checkout after the move")
    if (review) {
      assert.deepEqual(reviewAfter.review.candidate, carried.candidate, "the admitted review retains the exact candidate")
      assert.equal(reviewAfter.input.id, admitted.id)
      assert.equal(reviewAfter.input.messageID, admitted.messageID)
      assert.equal(await readFile(path.join(reviewAfter.review.directory, "src/api/account.js"), "utf8"), edited)
    }
    if (recover) {
      await assert.rejects(prepareMovedLaunch(moved, { sessionID: coordinator.sessionID, env: environment(moved) }), (error) => error.code === "NUREL_SESSION_MOVED" && error.message.includes(project) && error.message.includes("Start a new main session"))
      assert.equal((await takeMoveNote(reopened)).length, 1)
      assert.deepEqual(await takeMoveNote(reopened), [])
    }
    if (move && !recover) {
      const env = environment(moved)
      const prepared = await prepareMovedLaunch(moved, { sessionID: coordinator.sessionID, env })
      assert.equal(prepared.relocate, true)
      await relocateBeforeLaunch(prepared, executable, runtimeEnv(env, { cwd: moved, config: {}, projectConfig: false }))
    }
    const after = await serve(moved)
    if (recover) {
      const created = await after.client.session.create({ query: { directory: moved }, body: { title: "Fresh main after relocation" } })
      assert.equal(created.error, undefined)
      driving.sessionID = created.data.id
    }
    const current = { sessionID: reviewAfter?.review.sessionID ?? carried.sessionID, directory: reviewAfter?.review.directory ?? carried.worktree }
    const session = await after.client.session.get({ path: { id: current.sessionID }, query: { directory: current.directory } })
    const outcome = await drive(after.client, moved, "resume")
    const messages = await after.client.session.messages({ path: { id: current.sessionID }, query: { directory: current.directory } })
    const report = { role: review ? "reviewer" : "coder", actualRename: move, taskID: task.id, before: { sessionID: subject.sessionID, worktree: subject.directory, admission: admitted, messages: original.data, coderMessages: coderHistory.data, review: reviewBefore?.review, edited }, stopped, moved, carried, retained, reviewAfter, current, nativeSession: session.data, nativeSessionError: session.error, ...outcome, messages, requests }
    await writeFile(path.join(directory, "rehome-runtime-report.json"), JSON.stringify(report, null, 2))
    t.diagnostic(`Owned relocation evidence: ${directory}/rehome-runtime-report.json`)
    if (recover) {
      if (review) {
        assert.match(outcome.result.error, /moved from.*workflow_task_review/s)
        assert.equal(requests.filter((row) => row.moved && row.body.id_slot === 1).length, 0, "stale reviewer refusal sends no model request")
        const fresh = await drive(after.client, moved, "freshReview")
        assert.notEqual(fresh.reviewID, reviewBefore.review.id, "the old review was refunded and a new review is admitted")
        await until(async () => {
          const current = await createReviewExecution(reopened).inspect(fresh.reviewID)
          return current.input?.status === "completed" && current.verdict?.approved
        }, t.signal)
        const completed = await createReviewExecution(reopened).inspect(fresh.reviewID)
        assert.deepEqual(completed.review.candidate, task.candidate)
        assert.notEqual(completed.review.sessionID, subject.sessionID)
        assert.equal(completed.refund, undefined)
        await writeFile(path.join(directory, "rehome-recovery-report.json"), JSON.stringify({ task, originalReview: reviewBefore, fresh, completed, requests }, null, 2))
        await after.stop()
        return
      }
      assert.match(outcome.result.error, /moved from.*workflow_task_cancel.*continue_from/s)
      assert.equal(requests.filter((row) => row.moved && row.body.id_slot === 2).length, 0, "stale coder refusal sends no model request")
      const cancelled = await drive(after.client, moved, "cancel")
      assert.equal(cancelled.cancelled, true, JSON.stringify(cancelled))
      const continued = await drive(after.client, moved, "carry")
      const nextID = continued.id ?? continued.task?.id
      assert.ok(nextID, JSON.stringify(continued))
      await until(async () => {
        const next = await reopened.task(nextID)
        return next.sessionID && await readFile(path.join(next.worktree, "src/api/account.js"), "utf8").then((text) => text === edited, () => false)
      }, t.signal)
      const successor = await reopened.task(nextID)
      assert.notEqual(successor.sessionID, task.sessionID)
      await writeFile(path.join(directory, "rehome-recovery-report.json"), JSON.stringify({ task, cancelled, continued, successor, retained: await readFile(path.join(successor.worktree, "src/api/account.js"), "utf8"), requests }, null, 2))
      await after.stop()
      return
    }
    assert.equal(session.data?.id, subject.sessionID)
    assert.equal(session.data?.directory, current.directory)
    assert.equal(session.data?.parentID, coordinator.sessionID)
    assert.equal(outcome.resumed.started || outcome.observedExistingJob, true, JSON.stringify(outcome.resumed))
    assert.equal(outcome.result.error, undefined, JSON.stringify(outcome.result))
    assert.equal(outcome.completion?.id, admitted.id, "resume retains the original admission")
    assert.equal(outcome.completion?.status, "completed", "the same original input completed after the restart")
    assert.ok(requests.some((row) => row.moved && row.body.id_slot === (review ? 1 : 2)), "the resumed owner reached the actual endpoint")
    if (review) assert.equal(outcome.final.verdict?.approved, true, "the original exact review completed through its real verdict tool")
    await after.stop()
  })
}

// Waits for check to hold while the test runs: on a loaded machine the runtime took longer than the 60 s
// once given it here to reach each checkpoint. The test's own limit (signal) ends a wait that cannot succeed.
async function until(check, signal) {
  while (!await check()) await setTimeout(50, undefined, { signal }).catch(() => assert.fail("The owned runtime did not reach the relocation checkpoint before the test's time ran out"))
}
