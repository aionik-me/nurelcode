import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { execFile } from "node:child_process"
import { createServer } from "node:http"
import { promisify } from "node:util"
import { teamRegistry } from "./fixtures/team-registry.js"
import { withRuntimeFixture, seedRuntimePlugins } from "./fixtures/runtime-process.js"
import { privateEnvironment } from "../src/privacy.js"
import { buildConfig } from "../src/config.js"
import { transcript } from "../src/engine/index.js"
import { initBridge } from "../src/bridge.js"

const execute = promisify(execFile)
const executable = process.env.NURELCODE_TEST_OPENCODE

// The coder's late destination: a real OpenAI-compatible server that scripts its turns,
// answers native summaries and records every request that reached it.
async function writerServer(t, { compact }) {
  const requests = []
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${name}_${requests.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  const script = [call("write", { filePath: "src/api/native.txt", content: "PRIVATE NATIVE CODER\n" }), call("workflow_inbox", {}), call("workflow_message", { to: "coordinator", body: "Native coder produced its private file and read both requirements" }), call("workflow_task_commit", { message: "feat: native private candidate" }), call("workflow_task_done", {})]
  let turn = 0
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    const body = JSON.parse(Buffer.concat(chunks).toString())
    requests.push(body)
    const summary = request.headers["x-nurel-fixture-agent"] === transcript.summaryAgent
    const current = summary ? undefined : turn++
    const delta = summary ? { content: "SUMMARY: Continue the assigned coder task. Preserve its requirements; use the commit and submission tools." } : script[current] ?? { content: "Native writer finished" }
    const promptTokens = compact && !summary && current < 2 ? 524000 : 100
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: promptTokens, completion_tokens: 10, total_tokens: promptTokens + 10 } })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { requests, url: `http://127.0.0.1:${server.address().port}/v1` }
}

async function verifyNativeCoder(t, { compact = false, requestLimit, bridgePolicy = false } = {}) {
  await withRuntimeFixture({ name: compact ? "team-native-broker-compaction" : "team-native-broker", timeout: 120000, signal: t.signal, runtime: executable, keep: bridgePolicy && process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    // Kept only when asked for: a run that leaves a workspace behind fails (test/run.js).
    if (bridgePolicy && process.env.NUREL_KEEP_EVIDENCE === "1") t.diagnostic(`Private actual bridge policy admission evidence: ${directory}`)
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/.opencode", "project/src/api"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const git = (args) => execute("git", args, { cwd: project })
    await git(["init", "-q"])
    await git(["config", "user.name", "Native fixture"])
    await git(["config", "user.email", "fixture@invalid.example"])
    await writeFile(path.join(project, "src/api/account.js"), "export const account = 1\n")
    await git(["add", "src"])
    await git(["commit", "-qm", "fixture base"])
    const registry = teamRegistry()
    if (compact) registry.compaction = { ...registry.compaction, auto: true }
    if (requestLimit !== undefined) registry.specialists["glm-coder"].modelRequests = requestLimit
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    // Manual team mode keeps root recovery from hiding the scripted interruption.
    // The bridge case must get that policy from admission, despite an auto registry.
    registry.team = { ...registry.team, merge: bridgePolicy ? "auto" : "manual", worktreeSetup: "printf 'BOUNDED SETUP\\n' >> src/api/setup.txt" }
    if (bridgePolicy) await initBridge(project, { exchange: path.join(directory, "exchange"), peers: ["claude"], merge: "manual" })
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" }, late: { type: "api", key: "fixture" } }))
    const writer = await writerServer(t, { compact })
    const config = buildConfig(registry, filename, project)
    const team = config.plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
    config.plugin.unshift([new URL("./fixtures/team-broker-provider.js", import.meta.url).href, { workspace: project, evidence: directory, registry: filename, lateURL: writer.url, team }])
    config.agent.nurel.permission.probe_broker = "allow"
    await run(executable, ["run", "--format", "json", "--agent", "nurel", "Run native coder probe"], { cwd: project, env: {
      ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    } }, { timeout: 90000 })
    const report = JSON.parse(await readFile(path.join(directory, "native-broker-report.json"), "utf8"))
    if (bridgePolicy) {
      assert.equal(report.interrupted.snapshot.team.merge, "manual")
      assert.equal(report.finished.snapshot.team.merge, "manual")
      assert.equal(JSON.parse(await readFile(filename, "utf8")).team.merge, "auto", "bridge admission does not rewrite registry policy")
    }
    assert.ok(report.first.error)
    assert.equal(report.interrupted.phase, "interrupted")
    assert.ok(report.interrupted.sessionID)
    assert.equal(report.admissions.length, 1, "native compactions never create another durable coder admission")
    assert.equal(report.runner.record.nextSequence, 2)
    assert.equal(report.finished.deadlineAt, report.interrupted.deadlineAt)
    assert.equal(report.finished.snapshotDigest, report.interrupted.snapshotDigest)
    if (requestLimit !== undefined) {
      assert.ok(report.resumed.error)
      // A request budget is a checkpoint, never the task's end: the over-budget summary is refused,
      // its turn stops, and the task stays open to resume, the stop naming its limit.
      assert.deepEqual([report.finished.state, report.finished.phase], ["running", "interrupted"])
      assert.match(report.finished.lastError, /^Model-request budget reached: the coder's context compaction was refused, because the task used all 3 of its 3 model requests .* Next: workflow_task_resume/)
      assert.equal(report.finished.counters.modelRequests, requestLimit)
      assert.equal(report.finished.candidate, null)
      assert.equal(writer.requests.length, requestLimit, "the over-budget summary is refused before provider dispatch")
      assert.equal(report.runner.admission.messageID, report.messages.find((item) => item.info.role === "user").info.id)
      return
    }
    assert.equal(report.resumed.error, undefined)
    assert.equal(report.finished.sessionID, report.interrupted.sessionID)
    assert.equal(report.finished.counters.modelRequests, compact ? 8 : 6, "every native generation, including both summaries, charges the original task budget")
    assert.equal(report.finished.counters.toolCalls, 5)
    assert.equal(report.finished.state, "waiting-review")
    assert.equal(report.unauthorized, true)
    assert.equal(report.status.id, report.finished.id)
    assert.equal(report.status.model, "late/writer")
    assert.equal(report.status.context, 524288)
    assert.equal(Object.hasOwn(report.status, "snapshot"), false)
    assert.equal(Object.hasOwn(report.createdView, "prompt"), false)
    assert.equal(await readFile(path.join(report.finished.worktree, "src/api/setup.txt"), "utf8"), "BOUNDED SETUP\n", "default bounded setup runs once, before the crash and exact resume")
    assert.match(report.finished.candidate.ref, /^refs\/nurel\/candidates\//)
    assert.equal(report.rootFile, null)
    assert.equal(report.childFile, "PRIVATE NATIVE CODER\n")
    assert.equal(report.inbox.messages.length, 2, "the interrupted admission reports one failure before the coder's own message")
    const [notice, coderMessage] = report.inbox.messages
    assert.equal(notice.urgent, true)
    assert.equal(notice.intent, "finding")
    assert.ok(notice.body.includes(report.interrupted.id))
    assert.ok(notice.body.includes(report.interrupted.agent))
    assert.ok(notice.body.includes(report.interrupted.lastError))
    assert.match(notice.body, /Resolve it now, without waiting for the user: .*workflow_task_resume.*continues from its branch/)
    const marker = JSON.parse(await readFile(path.join(project, ".nurel/team/failure-notices", `${report.interrupted.id}.json`), "utf8"))
    assert.equal(marker.messageID, notice.id)
    assert.match(marker.deliveryKey, /^[a-f0-9]{64}$/)
    const receipt = JSON.parse(await readFile(path.join(project, `.nurel/team/mail/coordinator-${report.interrupted.coordinator.sessionID}/deliveries`, `${marker.deliveryKey}.json`), "utf8"))
    assert.equal(receipt.record.deliveryKey, marker.deliveryKey)
    assert.equal(receipt.record.id, notice.id)
    assert.equal(receipt.record.body, notice.body)
    assert.equal(coderMessage.urgent, false)
    assert.match(coderMessage.body, /Native coder produced/)
    const users = report.messages.filter((item) => item.info.role === "user")
    assert.equal(users.length, compact ? 5 : 1, "interruption retry keeps one admitted user; only native compaction adds C/K users")
    assert.equal(users[0].info.system, undefined, "the coder's turn carries no system of its own: its frozen system is its agent's prompt")
    assert.equal(users[0].info.model.providerID, "late")
    assert.equal(users[0].info.model.modelID, "writer")
    const requests = writer.requests
    assert.equal(requests.length, compact ? 8 : 6)
    assert.ok(requests.every((request) => request.model === "late-writer-fixture"))
    assert.ok(requests.every((request) => JSON.stringify(request.messages).includes("TypeScript backend specialist")))
    // Every request, the one the resume sent again included, leads with the coder's own prompt.
    assert.ok(requests.every((request) => request.messages[0].role === "system" && request.messages[0].content.startsWith("You are glm-coder, a coding specialist")))
    if (compact) {
      assert.equal(report.messages.filter((item) => item.info.role === "assistant" && item.info.summary === true).length, 2)
      assert.equal(new Set(requests.map((request) => JSON.stringify(request.messages.filter((message) => message.role === "system")))).size, 1, "every summary and continued turn keeps the original system prefix byte-for-byte")
    }
    const tools = report.messages.flatMap((item) => item.parts).filter((part) => part.type === "tool")
    assert.deepEqual(tools.map((part) => part.state.status), ["completed", "completed", "completed", "completed", "completed"])
    assert.match(tools.find((part) => part.tool === "write").state.output, /1 new message from coordinator/)
    assert.equal(JSON.parse(tools.find((part) => part.tool === "workflow_inbox").state.output).messages.length, 2)
    assert.ok(!JSON.stringify(requests).includes("Changed future profile"))
  })
}

test("installed runtime resumes a broker coder with a late destination, frozen profile, isolated edits and real team mail", { skip: !executable, timeout: 120000 }, (t) => verifyNativeCoder(t))
test("installed runtime freezes manual bridge policy over an auto registry through interruption and resume", { skip: !executable, timeout: 120000 }, (t) => verifyNativeCoder(t, { bridgePolicy: true }))
test("installed broker coder preserves its profile, budget, tools and final response across repeated native compaction", { skip: !executable, timeout: 120000 }, (t) => verifyNativeCoder(t, { compact: true }))
test("native compaction cannot reset or overrun the original coder request budget", { skip: !executable, timeout: 120000 }, (t) => verifyNativeCoder(t, { compact: true, requestLimit: 3 }))
