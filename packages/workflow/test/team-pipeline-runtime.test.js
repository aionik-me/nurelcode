import { test } from "node:test"
import assert from "node:assert/strict"
import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { buildConfig } from "../src/config.js"
import { gatewayThinkingPolicy, thinkingWatch } from "../src/generation.js"
import { THINKING_HEADER } from "../src/thinking-continuity.js"
import { TOKENS_HEADER } from "../src/engine-tokens.js"
import { privateEnvironment } from "../src/privacy.js"
import { teamStore } from "../src/team-store.js"
import { createTeamScheduler } from "../src/team-transport.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { isTeamWake } from "./fixtures/team-wake.js"
import { providerToolSchemas } from "./fixtures/provider-tool-schemas.js"
import { initBridge } from "../src/bridge.js"

const execute = promisify(execFile)
const executable = process.env.NURELCODE_TEST_OPENCODE

// One real llama.cpp-style server with three slots: the coordinator on 0, the reviewer
// on 1 and the coder on 2. Each role follows a script; every request is recorded.
async function teamServer(t, { manual = false, evidence, inferenceOff = false } = {}) {
  const requests = []
  const wire = []
  const exchanges = []
  const turns = { coordinator: 0, coder: 0, reviewer: 0 }
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${name}_${requests.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  const coder = [call("read", { filePath: "src/api/account.js" }), call("write", { filePath: "src/api/account.js", content: "export const account = 2\n" }),
    call("workflow_task_commit", { message: "feat: set the account to 2" }), call("workflow_review_request", { reviewer: "code-review" })]
  const reviewer = [call("read", { filePath: "src/api/account.js" }), call("workflow_review_diff", {}), call("workflow_review_diff", { path: "src/api/account.js" }),
    call("workflow_review_verdict", { approved: true, findings: "The account is now 2 as required; no defects." })]
  const coordinator = (body) => {
    if (manual) {
      const child = body.messages.some((message) => message.role === "user" && JSON.stringify(message.content).includes("MANUAL_NATIVE_COORDINATOR"))
      const recent = body.messages.slice(body.messages.findLastIndex((message) => message.role === "user"))
      const results = recent.filter((message) => message.role === "tool")
      const user = JSON.stringify(recent[0])
      if (!child) return results.length ? { content: "Manual pipeline collection finished." } : call("workflow_agent_result", { task_id: "manual-pipeline-probe" })
      if (isTeamWake(user)) return results.length ? { content: "Team update read." } : call("workflow_inbox", {})
      if (!user.includes("INTEGRATE_MANUAL_NATIVE")) return results.length ? { content: "The coder is assigned; I am ending my turn." }
        : call("workflow_task_start", { agent: "glm-coder", title: "Set the account", prompt: "Set the exported account in src/api/account.js to 2, commit it and request a code-review.", paths: ["src/api/**"] })
      const started = JSON.parse(body.messages.find((message) => message.role === "tool").content)
      if (!results.length) return call("workflow_task_integrate", { task_id: started.id })
      return /"state":"merged"/.test(typeof results.at(-1).content === "string" ? results.at(-1).content : JSON.stringify(results.at(-1).content))
        ? { content: "Explicit manual integration finished." } : call("workflow_task_status", { task_id: started.id })
    }
    const turn = turns.coordinator++
    if (turn === 0) return call("workflow_task_start", { agent: "glm-coder", title: "Set the account", prompt: "Set the exported account in src/api/account.js to 2, commit it and request a code-review.", paths: ["src/api/**"] })
    const results = body.messages.filter((message) => message.role === "tool").map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content))
    const started = JSON.parse(results[0])
    const last = results.at(-1)
    if (/"state":"(merged|failed|rejected|timed-out|cancelled)"/.test(last) || turn > 400) return { content: `Task ${started.id} finished.` }
    // A ready task is merged on request; the status then reports the integration.
    if (/"state":"ready"/.test(last) && !results.some((result) => /"queued":/.test(result))) return call("workflow_task_integrate", { task_id: started.id })
    return call("workflow_task_status", { task_id: started.id })
  }
  const server = createServer(async (request, response) => {
    const exchange = inferenceOff ? { method: request.method, path: request.url, request: {
      thinking: request.headers[THINKING_HEADER.toLowerCase()] ?? null, tokens: request.headers[TOKENS_HEADER.toLowerCase()] ?? null,
    } } : undefined
    if (exchange) {
      exchanges.push(exchange)
      response.once("finish", () => { exchange.response = {
        thinking: response.getHeader(THINKING_HEADER) ?? null, tokens: response.getHeader(TOKENS_HEADER) ?? null,
      } })
    }
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method === "GET" && request.url === "/slots") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([0, 1, 2].map((id) => ({ id, is_processing: false }))))
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    const raw = Buffer.concat(chunks)
    const body = JSON.parse(raw.toString())
    wire.push({ slot: body.id_slot, bodySource: "http-request-body", ...providerToolSchemas(body, raw) })
    if (evidence) await appendFile(path.join(evidence, "provider-wire.jsonl"), `${JSON.stringify(wire.at(-1))}\n`, { mode: 0o600 })
    if (exchange) exchange.slot = body.id_slot
    requests.push(body)
    if (manual) await appendFile(path.join(evidence, "requests.jsonl"), `${JSON.stringify(body)}\n`)
    const role = ["coordinator", "reviewer", "coder"][body.id_slot]
    // Pace the coordinator's status polls so the coder and reviewer can work.
    if (role === "coordinator" && (manual || turns.coordinator > 1)) await new Promise((resolve) => setTimeout(resolve, 200))
    const delta = role === "coordinator" ? coordinator(body) : (role === "coder" ? coder : reviewer)[turns[role]++] ?? { content: `${role} finished.` }
    response.setHeader("content-type", "text/event-stream")
    response.writeHead(200)
    response.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { ...delta, ...(inferenceOff ? { reasoning_content: `ORDINARY-REASONING-${role}` } : {}) }, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { requests, wire, exchanges, url: `http://127.0.0.1:${server.address().port}/v1` }
}

async function verifyPipeline(t, { manual = false, inferenceOff = false } = {}) {
  await withRuntimeFixture({ name: "team-pipeline", timeout: 180000, signal: t.signal, runtime: executable, keep: (manual || inferenceOff) && process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    // Kept only when asked for: a run that leaves a workspace behind fails (test/run.js).
    if (manual && process.env.NUREL_KEEP_EVIDENCE === "1") t.diagnostic(`Private actual manual pipeline evidence: ${directory}`)
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/src/api"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const git = (args) => execute("git", args, { cwd: project })
    await git(["init", "-q", "-b", "main"])
    await writeFile(path.join(project, "src/api/account.js"), "export const account = 1\n")
    await git(["add", "src"])
    await git(["-c", "user.name=Pipeline fixture", "-c", "user.email=fixture@invalid.example", "commit", "-qm", "fixture base"])
    // The team works where git has no identity and cannot guess one, as on a machine without
    // user.name and user.email whose host name has no domain ("Author identity unknown").
    await writeFile(path.join(directory, "home/.gitconfig"), "[user]\n\tuseConfigOnly = true\n")
    const server = await teamServer(t, { manual, evidence: directory, inferenceOff })
    const registry = teamRegistry()
    registry.providers.lan.baseURL = server.url
    if (inferenceOff) {
      assert.equal(registry.providers.lan.kind, "openai-compatible")
      Object.values(registry.providers.lan.models).forEach((model) => {
        model.reasoning = true
        model.generation = { ...model.generation, reasoningRetention: "all", thinkingTokens: "server" }
        assert.deepEqual(thinkingWatch(registry.providers.lan, model), {})
        assert.equal(gatewayThinkingPolicy(registry.providers.lan, model), undefined)
      })
    }
    const profiles = [
      { role: "coordinator", agent: "nurel", reference: registry.main, slot: 0 },
      { role: "coder", agent: "glm-coder", reference: registry.specialists["glm-coder"].model, slot: 2 },
      { role: "reviewer", agent: "code-review", reference: registry.specialists["code-review"].model, slot: 1 },
    ]
    registry.team = { ...registry.team, ...(manual ? { merge: "auto" } : {}), test: "grep -q 'account = 2' src/api/account.js" }
    if (manual) await initBridge(project, { exchange: path.join(directory, "exchange"), peers: ["claude"], merge: "manual" })
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    const config = buildConfig(registry, filename, project)
    const generation = config.plugin.find((plugin) => Array.isArray(plugin) && plugin[0].endsWith("generation-plugin.js"))?.[1]
    if (inferenceOff) profiles.forEach((profile) => {
      assert.deepEqual(generation.models[profile.reference].watch, {})
      assert.equal(generation.models[profile.reference].thinkingTokens, "server")
      assert.equal(generation.roles[profile.agent], profile.role)
    })
    if (manual) {
      config.agent.title = { disable: true }
      config.agent.summary = { disable: true }
      config.plugin.push([new URL("./fixtures/manual-pipeline-provider.js", import.meta.url).href, { workspace: project, evidence: directory }])
    }
    const { stdout } = await run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Have glm-coder set the account to 2 and get it reviewed"], { cwd: project, env: {
      ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    } }, { name: "team-pipeline", timeout: 150000 })
    const logs = await Promise.all((await readdir(path.join(directory, "data/opencode/log")).catch(() => [])).map((name) => readFile(path.join(directory, "data/opencode/log", name), "utf8")))
    assert.doesNotMatch(logs.join("\n"), /failed to load plugin|plugin config hook failed/)
    assert.match(stdout, /finished\./)
    if (manual) {
      const collection = stdout.split("\n").filter(Boolean).map(JSON.parse).find((event) => event.type === "tool_use" && event.part.tool === "workflow_agent_result")
      assert.equal(collection?.part.state.status, "completed", collection?.part.state.error)
      const report = JSON.parse(await readFile(path.join(directory, "manual-pipeline-report.json"), "utf8"))
      assert.equal(report.before.task.snapshot.team.merge, "manual")
      assert.equal(JSON.parse(await readFile(filename, "utf8")).team.merge, "auto")
      assert.equal(report.before.task.state, "ready")
      assert.equal(report.before.verdict.approved, true)
      assert.deepEqual(report.before.verdict.candidate, report.before.task.candidate)
      assert.equal(report.before.verdict.reviewID, report.before.review.id)
      assert.equal(report.before.verdict.sessionID, report.before.review.sessionID)
      assert.notEqual(report.before.review.sessionID, report.before.task.sessionID)
      assert.equal(report.before.check.status, "passed")
      assert.equal(report.before.check.verifiedAfter, true)
      assert.deepEqual(report.before.check.candidate, report.before.task.candidate)
      assert.deepEqual(report.before.review.candidate, report.before.task.candidate)
      assert.equal(report.created.parentID, report.parent)
      assert.deepEqual(report.before.queue, [])
      assert.equal(report.before.root, "export const account = 1\n")
      assert.ok(report.observations.length >= 2)
      assert.ok(report.observations.at(-1).at - report.observations[0].at >= 11000)
      assert.ok(report.observations.every((sample) => sample.task.state === "ready" && sample.task.snapshot.team.merge === "manual" && sample.queue.length === 0
        && sample.head === report.before.head && sample.root === report.before.root && sample.attached.includes(report.coordinator)
        && sample.status[report.parent]?.type === "busy" && (!sample.status[report.coordinator] || sample.status[report.coordinator].type === "idle")))
      assert.equal(report.integration.info.sessionID, report.coordinator)
      assert.equal(report.integration.info.finish, "stop")
      assert.ok(report.integration.parts.some((part) => part.type === "text" && part.text === "Explicit manual integration finished."))
      const integrateAt = report.messages.findIndex((message) => message.info.role === "user" && message.parts.some((part) => part.type === "text" && part.text.includes("INTEGRATE_MANUAL_NATIVE")))
      assert.ok(integrateAt > 0)
      assert.ok(!report.messages.slice(0, integrateAt).flatMap((message) => message.parts).some((part) => part.type === "tool" && part.tool === "workflow_task_integrate"))
      const tools = report.messages.slice(integrateAt).flatMap((message) => message.parts).filter((part) => part.type === "tool" && part.tool === "workflow_task_integrate")
      assert.equal(tools.length, 1)
      assert.equal(tools[0].state.status, "completed")
      assert.equal(tools[0].state.input.task_id, report.before.task.id)
    }
    const store = await teamStore(project)
    const [queued] = await store.records("integration-queue").list()
    const request = await store.records("integration-queue").read(queued)
    assert.equal(request.status, "merged", request.detail)
    const task = await store.task(request.taskID)
    assert.equal(task.state, "merged", JSON.stringify(task.lastError ?? task.state))
    const review = await store.records("reviews").read(`${task.reviewID}.json`)
    const verdict = await store.records("review-verdicts").read(`${review.id}.json`)
    assert.deepEqual(review.candidate, task.candidate)
    assert.equal(verdict.approved, true)
    assert.equal((await store.records(`review-checks/${review.id}`).read("test.json")).status, "passed")
    assert.equal(await readFile(path.join(project, "src/api/account.js"), "utf8"), "export const account = 2\n", "integration brought the reviewed candidate into the main checkout")
    assert.equal((await execute("git", ["rev-parse", "HEAD"], { cwd: project })).stdout.trim(), task.candidate.commit)
    for (const commit of [task.candidate.writerCommit, task.candidate.commit])
      assert.equal((await execute("git", ["log", "-n", "1", "--format=%an <%ae> / %cn <%ce>", commit], { cwd: project })).stdout.trim(),
        "glm-coder (NurelCode) <nurelcode@localhost> / glm-coder (NurelCode) <nurelcode@localhost>", "the coder's commit and its candidate carry NurelCode's identity")
    assert.equal((await execute("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: project })).stdout.trim(), "", "index and tracked files equal the merged candidate")
    const slots = server.requests.map((body) => body.id_slot)
    assert.deepEqual([...new Set(slots)].sort(), [0, 1, 2], "coordinator, reviewer and coder each used their own slot")
    assert.ok(server.requests.filter((body) => body.id_slot === 2).length >= 5 && server.requests.filter((body) => body.id_slot === 1).length >= 5)
    const schemas = profiles.map((profile) => {
      const rows = server.wire.filter((row) => row.slot === profile.slot)
      // No plugin is ready in this fixture, so no role is offered the asset tools: they come with Blender.
      const expected = []
      assert.ok(rows.length)
      rows.forEach((row) => assert.deepEqual(row.assetToolNames, expected, `${profile.role}'s actual request offers only its asset tools`))
      assert.equal(new Set(rows.map((row) => row.assetSchemasSHA256)).size, 1, "asset schemas stay fixed across this role's turns")
      assert.equal(new Set(rows.map((row) => row.assetSchemaContributionJSONBytes)).size, 1)
      return { role: profile.role, slot: profile.slot, requests: rows.length, firstRequest: rows[0] }
    })
    t.diagnostic(JSON.stringify({ gate: "asset-schema-wire-v1", profile: manual ? "manual-bridge" : "ordinary", schemas, tokenCount: null }))
    const scheduler = await createTeamScheduler({ workspace: project, configuredLanes: [{ main: true, reference: registry.main, provider: registry.providers.lan, model: registry.providers.lan.models.glm }] })
    const physical = `127.0.0.1:${new URL(server.url).port}`
    for (const slot of [0, 1, 2]) {
      const lane = await scheduler.inspect(`${physical}#${slot}`)
      assert.equal(lane.leases.length, 0, `slot ${slot} holds no lease`)
      assert.equal(lane.completed.length, slots.filter((value) => value === slot).length, `every slot ${slot} request held and released its lane`)
    }
    if (inferenceOff) {
      assert.equal(server.exchanges.filter((exchange) => exchange.method === "POST" && exchange.path === "/v1/chat/completions").length, server.requests.length)
      assert.ok(server.exchanges.every((exchange) => exchange.response
        && [exchange.request, exchange.response].every((headers) => headers.thinking === null && headers.tokens === null)))
      const reasoning = Object.fromEntries(profiles.map((profile) => [profile.role, server.requests.some((body) => body.id_slot === profile.slot
        && body.messages.some((message) => message.role === "assistant" && message.reasoning_content?.includes(`ORDINARY-REASONING-${profile.role}`)))]))
      assert.ok(profiles.every((profile) => reasoning[profile.role]), "ordinary reasoning is retained in subsequent requests for all three roles")
      t.diagnostic(JSON.stringify({ gate: "G0/G7", profile: "ordinary-inference-off", ...(process.env.NUREL_KEEP_EVIDENCE === "1" ? { evidence: directory } : {}), taskID: task.id,
        candidate: task.candidate, reviewID: review.id, verdictApproved: verdict.approved,
        profiles: profiles.map((profile) => ({ ...profile, watch: generation.models[profile.reference].watch,
          thinkingTokens: generation.models[profile.reference].thinkingTokens, reasoningReplayed: reasoning[profile.role] })), exchanges: server.exchanges }))
    }
  })
}

test("installed runtime: the launched team configuration runs coordinator, coder, exact review, broker check and integration to merged", { skip: !executable, timeout: 180000 }, (t) => verifyPipeline(t, { inferenceOff: true }))
test("installed runtime: manual Bridge waits at an attached idle reviewed candidate until explicit coordinator integration", { skip: !executable, timeout: 180000 }, (t) => verifyPipeline(t, { manual: true }))
