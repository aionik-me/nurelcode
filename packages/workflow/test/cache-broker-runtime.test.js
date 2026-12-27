import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { teamRegistry } from "./fixtures/team-registry.js"
import { withRuntimeFixture, seedRuntimePlugins } from "./fixtures/runtime-process.js"
import { privateEnvironment } from "../src/privacy.js"
import { buildConfig } from "../src/config.js"
import { transcript } from "../src/engine/index.js"

const execute = promisify(execFile)
const executable = process.env.NURELCODE_TEST_OPENCODE

async function verifyNativeCoder(t, { compact = false, requestLimit, cacheReasoning = false } = {}) {
  const compactions = compact ? cacheReasoning ? 1 : 2 : 0
  await withRuntimeFixture({ name: compact ? "team-native-broker-compaction" : "team-native-broker", timeout: 120000, signal: t.signal, runtime: executable,
    keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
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
    // Manual merge: the root resumes nothing by itself, so the interruption reaches the coordinator at once.
    registry.team = { ...registry.team, merge: "manual", worktreeSetup: "printf 'BOUNDED SETUP\\n' >> src/api/setup.txt" }
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" }, late: { type: "api", key: "fixture" } }))
    const config = buildConfig(registry, filename, project)
    // This in-process wire probe delegates the production team hooks below.
    // Keep its position after model-sync: configuring it first would put the
    // agent-header stripping layer outside generation and hide compaction from it.
    config.plugin = config.plugin.map((entry) => entry[0].endsWith("/team-plugin.js")
      ? [new URL("./fixtures/cache-broker-provider.js", import.meta.url).href, { workspace: project, evidence: directory, registry: filename, compact, cacheReasoning, team: entry[1] }]
      : entry)
    config.agent.nurel.permission.probe_broker = "allow"
    await run(executable, ["run", "--format", "json", "--agent", "nurel", "Run native coder probe"], { cwd: project, env: {
      ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    } }, { timeout: 90000 })
    const report = JSON.parse(await readFile(path.join(directory, "native-broker-report.json"), "utf8"))
    assert.ok(report.first.error)
    assert.equal(report.interrupted.phase, "interrupted")
    assert.ok(report.interrupted.sessionID)
    assert.equal(report.admissions.length, 1, "native compactions never create another durable coder admission")
    assert.equal(report.runner.record.nextSequence, 2)
    assert.equal(report.finished.deadlineAt, report.interrupted.deadlineAt)
    assert.equal(report.finished.snapshotDigest, report.interrupted.snapshotDigest)
    if (requestLimit !== undefined) {
      assert.ok(report.resumed.error)
      assert.equal(report.finished.state, "timed-out")
      assert.equal(report.finished.counters.modelRequests, requestLimit)
      assert.equal(report.finished.candidate, null)
      const requests = JSON.parse(await readFile(path.join(directory, "native-writer-requests.json"), "utf8"))
      assert.equal(requests.length, requestLimit, "the over-budget summary is refused before provider dispatch")
      assert.equal(report.runner.admission.messageID, report.messages.find((item) => item.info.role === "user").info.id)
      return
    }
    assert.equal(report.resumed.error, undefined)
    assert.equal(report.finished.sessionID, report.interrupted.sessionID)
    assert.equal(report.finished.counters.modelRequests, 6 + compactions, "every native generation, including summaries, charges the original task budget")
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
    assert.equal(users.length, 1 + 2 * compactions, "interruption retry keeps one admitted user; only native compaction adds C/K users")
    assert.equal(users[0].info.system, undefined, "the coder's turn carries no system of its own: its frozen system is its agent's prompt")
    assert.equal(users[0].info.model.providerID, "late")
    assert.equal(users[0].info.model.modelID, "writer")
    const requests = JSON.parse(await readFile(path.join(directory, "native-writer-requests.json"), "utf8"))
    assert.equal(requests.length, 6 + compactions)
    assert.ok(requests.every((request) => request.model === "late-writer-fixture"))
    assert.ok(requests.every((request) => JSON.stringify(request.messages).includes("TypeScript backend specialist")))
    if (compact) {
      assert.equal(report.messages.filter((item) => item.info.role === "assistant" && item.info.summary === true).length, compactions)
      assert.equal(new Set(requests.map((request) => JSON.stringify(request.messages.filter((message) => message.role === "system")))).size, 1, "every summary and continued turn keeps the original system prefix byte-for-byte")
    }
    if (cacheReasoning) {
      const agents = JSON.parse(await readFile(path.join(directory, "native-writer-agents.json"), "utf8"))
      assert.equal(agents.length, requests.length)
      const summaryIndex = agents.findIndex((agent) => agent === transcript.summaryAgent)
      assert.ok(summaryIndex >= 2, "a normal follow-up request first caches the earlier assistant's reasoning")
      const previous = requests[summaryIndex - 1]
      const summary = requests[summaryIndex]
      assert.ok(previous.messages.some((message) => message.reasoning_content?.includes("CACHED CODER THINKING 0")), "reasoning is present in the actual normal wire history")
      assert.ok(JSON.stringify(summary.messages.slice(0, previous.messages.length)) === JSON.stringify(previous.messages), "summary history extends the complete cached normal prompt byte-for-byte")
      assert.ok(summary.messages.some((message) => message.reasoning_content?.includes("CACHED CODER THINKING 1")), "the latest generated reasoning remains available to the cached summary")
    }
    const tools = report.messages.flatMap((item) => item.parts).filter((part) => part.type === "tool")
    assert.deepEqual(tools.map((part) => part.state.status), ["completed", "completed", "completed", "completed", "completed"])
    assert.match(tools.find((part) => part.tool === "write").state.output, /1 new message from coordinator/)
    assert.equal(JSON.parse(tools.find((part) => part.tool === "workflow_inbox").state.output).messages.length, 2)
    assert.ok(!JSON.stringify(requests).includes("Changed future profile"))
    t.diagnostic(`Private native broker evidence: ${directory}`)
  })
}

test("current-turn reasoning retention preserves the actual native summary's cached history prefix", { skip: !executable, timeout: 120000 }, (t) => verifyNativeCoder(t, { compact: true, cacheReasoning: true }))
