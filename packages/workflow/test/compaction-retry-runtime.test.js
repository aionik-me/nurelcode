import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { once } from "node:events"
import { mkdir, writeFile } from "node:fs/promises"
import http from "node:http"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { promisify } from "node:util"
import { compactionTrigger, turnCompactionPoint } from "../src/compaction.js"
import { buildConfig } from "../src/config.js"
import { COMPACTED_NUDGE } from "../src/cut-off.js"
import { transcript } from "../src/engine/index.js"
import { privateEnvironment } from "../src/privacy.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { freePort, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const execute = promisify(execFile)
const executable = process.env.NURELCODE_TEST_OPENCODE

async function withCoordinatorServer(t, { emptySummaries, retryDelayMs = 200, wakeTokens = 3000, onSummary, onNudge, onTurn }, check) {
  return withRuntimeFixture({ name: t.name, timeout: 110000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project", "tmp"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory, process.env.NURELCODE_TEST_PLUGIN_MODULES?.split(path.delimiter))
    const project = path.join(directory, "project")
    for (const args of [["init", "-q", "-b", "main"], ["config", "user.name", "Fixture"], ["config", "user.email", "fixture@invalid.example"]]) await execute("git", args, { cwd: project })
    await writeFile(path.join(project, "README.md"), "fixture\n")
    for (const args of [["add", "."], ["commit", "-qm", "base"]]) await execute("git", args, { cwd: project })

    const registry = teamRegistry()
    registry.compaction = { auto: true, prune: false }
    Object.assign(registry.providers.lan.models.glm, { id: "fixture-glm", context: 65536, contextMode: "manual", tools: true })
    const model = registry.providers.lan.models.glm
    const trigger = compactionTrigger(registry, model, registry.providers.lan, false)
    const point = turnCompactionPoint(trigger)
    const stopped = Math.floor((point + trigger) / 2)
    assert.ok(point < stopped && stopped < trigger)

    const chats = []
    const bodies = []
    let summaryCalls = 0
    const sendSSE = (response, delta, prompt) => response.writeHead(200, { "content-type": "text/event-stream" }).end(
      `data: ${JSON.stringify({ id: "fixture-retry", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: "stop" }],
        usage: { prompt_tokens: prompt, completion_tokens: 20, total_tokens: prompt + 20 } })}\n\ndata: [DONE]\n\n`)
    const fake = http.createServer(async (request, response) => {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      if (request.method === "GET" && request.url === "/slots") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([0, 1, 2].map((id) => ({ id, is_processing: false }))))
      if (request.method === "GET") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: "fixture-glm", object: "model", owned_by: "fixture" }] }))
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      const last = JSON.stringify(body.messages.at(-1))
      const isSummary = last.includes("NurelCode checkpoint") || last.includes("<conversation>")
      const kind = isSummary ? "summary"
        : last.includes(COMPACTED_NUDGE.slice(0, 50)) ? "nudge"
          : last.includes("Team wake:") ? "wake"
            : last.includes("The conversation above was summarised") ? "continued" : "turn"
      chats.push(kind)
      bodies.push({ kind, messages: body.messages.filter((m) => m.role !== "system") })
      if (isSummary) {
        summaryCalls++
        if (onSummary) await onSummary(summaryCalls)
        if (summaryCalls <= emptySummaries) return sendSSE(response, { reasoning_content: "Thinking about what happened." }, 2000)
        return sendSSE(response, { content: "## Objective\n- Finish the task.\n\n## Next Steps\n- Continue." }, 2000)
      }
      if (kind === "wake") {
        if (onTurn) await onTurn(kind, body)
        return sendSSE(response, { content: "Handled the wake notice." }, wakeTokens === "near-limit" ? stopped : wakeTokens)
      }
      if (kind === "continued") return sendSSE(response, { content: "Continued after summary." }, wakeTokens === "near-limit" && JSON.stringify(body.messages).includes("Team wake:") ? stopped : 3000)
      if (kind === "nudge") {
        if (onNudge) await onNudge()
        return sendSSE(response, { content: "Continued after compaction." }, 3000)
      }
      if (onTurn) await onTurn(kind, body)
      return sendSSE(response, { content: "First turn done near context limit." }, stopped)
    })
    fake.listen(0, "127.0.0.1")
    await once(fake, "listening")
    t.after(() => fake.close())
    registry.providers.lan.baseURL = `http://127.0.0.1:${fake.address().port}/v1`
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    const config = buildConfig(registry, filename, project)
    config.agent.title = { disable: true }
    const cutOffEntry = config.plugin.find((entry) => Array.isArray(entry) && entry[0].endsWith("/cut-off-plugin.js"))
    if (cutOffEntry) cutOffEntry[1].compactionRetryMs = retryDelayMs

    const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
      XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
      TMPDIR: path.join(directory, "tmp"), OPENCODE_TEST_HOME: path.join(directory, "test-home"), OPENCODE_DISABLE_PROJECT_CONFIG: "true",
      NURELCODE_KEY_STORE: "file", SHELL: "/bin/sh", ENV: "/dev/null", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }
    const port = await freePort()
    const base = `http://127.0.0.1:${port}`
    const until = async (check, what, timeout = 30000) => {
      const deadline = performance.now() + timeout
      while (performance.now() < deadline) {
        const value = await check()
        if (value) return value
        await setTimeout(100)
      }
      throw new Error(`${what} did not happen within ${timeout / 1000} s`)
    }
    const api = async (method, route, body) => {
      const response = await fetch(`${base}${route}${route.includes("?") ? "&" : "?"}directory=${encodeURIComponent(project)}`,
        { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(20000) })
      const text = await response.text()
      assert.ok(response.ok, `${method} ${route}: ${text.slice(0, 400)}`)
      return text ? JSON.parse(text) : null
    }
    const stop = new AbortController()
    const server = run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: project, env }, { name: "serve", timeout: 100000, stop: stop.signal })
      .then((value) => ({ value }), (error) => ({ error }))
    try {
      await until(() => fetch(`${base}/global/health`, { signal: AbortSignal.timeout(500) }).then((response) => response.ok, () => false), "server start")
      const session = await api("POST", "/session", { title: t.name })
      await check({ api, until, session, chats, bodies, summaryCalls: () => summaryCalls })
    } finally {
      stop.abort()
      const ended = await server
      if (ended.error) throw ended.error
    }
  })
}

test("installed runtime: an empty automatic compaction summary retries once automatically on its marker and shrinks history", { skip: !executable, timeout: 120000 }, (t) =>
  withCoordinatorServer(t, { emptySummaries: 1 }, async ({ api, until, session, chats, bodies, summaryCalls }) => {
    const messages = () => api("GET", `/session/${session.id}/message`)
    await api("POST", `/session/${session.id}/prompt_async`, { agent: "nurel", parts: [{ type: "text", text: "Start work." }] })
    await until(async () => (await messages()).some((message) => message.parts.some((part) => part.type === "text" && part.text === "Continued after compaction.")), "continued turn after retried summary")
    const ended = await messages()
    const summaries = ended.filter((message) => transcript.isSummary(message.info))
    assert.equal(summaries.length, 1, "one stored summary, no failure left in history")
    assert.equal(summaries[0].info.finish, "stop")
    assert.equal(summaries[0].info.error, undefined)
    assert.equal(summaryCalls(), 2, "the empty first attempt was retried once automatically")
    assert.ok(ended.some((message) => message.parts.some((part) => part.type === "text" && part.text === COMPACTED_NUDGE)), "compacted note is added once compaction succeeds")
    assert.deepEqual(chats, ["turn", "summary", "summary", "nudge"])
    const nudge = bodies.find((body) => body.kind === "nudge")
    assert.ok(!JSON.stringify(nudge?.messages).includes("First turn done near context limit."), "old turn was dropped after compaction succeeded on its marker")
    const active = transcript.activeHistory(ended.toReversed(), true)
    assert.ok(!active.some((message) => message.parts.some((part) => part.type === "text" && part.text === "First turn done near context limit.")), "activeHistory agrees with runtime")
  }))

test("installed runtime: (i) after a terminal empty summary, harness retry on a fresh marker succeeds, drops old history, suppresses bare continue, sends one COMPACTED_NUDGE, and a later wake gets a normal reply", { skip: !executable, timeout: 120000 }, (t) =>
  withCoordinatorServer(t, { emptySummaries: 2 }, async ({ api, until, session, bodies, summaryCalls }) => {
    const messages = () => api("GET", `/session/${session.id}/message`)
    await api("POST", `/session/${session.id}/prompt_async`, { agent: "nurel", parts: [{ type: "text", text: "Start work." }] })
    await until(async () => (await messages()).some((message) => message.parts.some((part) => part.type === "text" && part.text === "Continued after compaction.")), "continued reply after harness retry")
    await setTimeout(1000)
    const afterRetry = await messages()
    const nudges = afterRetry.filter((message) => message.parts.some((part) => part.type === "text" && part.text === COMPACTED_NUDGE))
    assert.equal(nudges.length, 1, "exactly one COMPACTED_NUDGE after harness retry succeeds")
    const markers = afterRetry.filter((message) => transcript.isAutoCompaction(message))
    assert.equal(markers.length, 2, "original failed marker plus one fresh retry marker")
    const okSummary = afterRetry.find((message) => transcript.isSummary(message.info) && message.info.finish === "stop")
    assert.equal(okSummary?.info.parentID, markers[1].info.id, "retry summary answers the fresh marker C2")
    const continuations = afterRetry.filter((message) => transcript.isContinuation(message))
    assert.equal(continuations.length, 0, "runtime bare continuation suppressed once turnEnd sees past the failed pair")
    const postRetryTurns = afterRetry.slice(afterRetry.indexOf(okSummary) + 1).filter((message) => message.info.role === "assistant")
    assert.equal(postRetryTurns.length, 1, "exactly one reply answering that single COMPACTED_NUDGE")
    const active = transcript.activeHistory(afterRetry.toReversed(), true)
    assert.deepEqual(active.slice(0, 3).map((message) => message.info.id), [markers[1].info.id, okSummary.info.id, nudges[0].info.id], "activeHistory starts at [C2, S2, COMPACTED_NUDGE]")
    const nudge = bodies.find((body) => body.kind === "nudge")
    assert.ok(!JSON.stringify(nudge?.messages).includes("First turn done near context limit."), "old history dropped from model request")
    assert.equal(summaryCalls(), 3)

    // A later wake gets a normal reply without triggering another compaction.
    await api("POST", `/session/${session.id}/prompt_async`, { agent: "nurel", parts: [{ type: "text", text: "Team wake: task finished." }] })
    await until(async () => (await messages()).some((message) => message.parts.some((part) => part.type === "text" && part.text === "Handled the wake notice.")), "normal wake reply")
    assert.equal(summaryCalls(), 3, "no extra compaction on the later wake")
  }))

test("installed runtime: (ii) when both compactions fail, no false note is added, a wake unlocks via case 1, and the next turn end compacts on a fresh marker and shrinks history", { skip: !executable, timeout: 120000 }, (t) =>
  withCoordinatorServer(t, { emptySummaries: 4, wakeTokens: "near-limit" }, async ({ api, until, session, bodies, summaryCalls }) => {
    const messages = () => api("GET", `/session/${session.id}/message`)
    await api("POST", `/session/${session.id}/prompt_async`, { agent: "nurel", parts: [{ type: "text", text: "Start work." }] })
    await until(async () => (await messages()).filter((message) => transcript.isSummary(message.info) && message.info.error && message.info.time?.completed > 0).length === 2, "both automatic compactions failed")
    await setTimeout(1000)
    const afterDoubleFail = await messages()
    assert.equal(summaryCalls(), 4, "initial + in-stream retry, then one harness retry + its in-stream retry, then stopped")
    assert.ok(!afterDoubleFail.some((message) => message.parts.some((part) => part.type === "text" && part.text === COMPACTED_NUDGE)), "no false compacted note after double failure")

    // Wake arrives: Case 1 unlocks it; its reply ends near the context limit, so the next turn end compacts on a fresh marker and shrinks history.
    await api("POST", `/session/${session.id}/prompt_async`, { agent: "nurel", parts: [{ type: "text", text: "Team wake: task finished." }] })
    await until(async () => (await messages()).some((message) => message.parts.some((part) => part.type === "text" && part.text === "Continued after compaction.")), "next turn compacted on fresh marker and continued")
    const ended = await messages()
    const wake = ended.find((message) => message.info.role === "user" && message.parts.some((part) => part.type === "text" && part.text === "Team wake: task finished."))
    const wakeSummary = ended.find((message) => transcript.isSummary(message.info) && message.info.parentID === wake.info.id)
    assert.ok(wakeSummary && wakeSummary.info.finish === "stop" && !wakeSummary.info.error, "case 1 unlocked the wake summary")
    assert.ok(!ended.some((message) => message.info.error?.data?.message?.includes("Coordinator summary does not answer a compaction user")), "no refusal lock")
    const nudge = bodies.find((body) => body.kind === "nudge")
    assert.ok(!JSON.stringify(nudge?.messages).includes("First turn done near context limit."), "next turn end compacted on a fresh marker and dropped old history")
    const active = transcript.activeHistory(ended.toReversed(), true)
    assert.ok(!active.some((message) => message.parts.some((part) => part.type === "text" && part.text === "First turn done near context limit.")), "activeHistory agrees with runtime after fresh compaction")
  }))

test("installed runtime: (iii) a wake delivered while the harness retry is running is answered once after the retry", { skip: !executable, timeout: 120000 }, (t) => {
  const retryStarted = Promise.withResolvers()
  const releaseRetry = Promise.withResolvers()
  return withCoordinatorServer(t, { emptySummaries: 2, onSummary: async (call) => {
    if (call === 3) {
      retryStarted.resolve()
      await releaseRetry.promise
    }
  } }, async ({ api, until, session, chats, bodies }) => {
    const messages = () => api("GET", `/session/${session.id}/message`)
    await api("POST", `/session/${session.id}/prompt_async`, { agent: "nurel", parts: [{ type: "text", text: "Start work." }] })
    await retryStarted.promise
    // Deliver a wake while the harness retry summary is actively in flight, and release the retry only
    // once the wake is stored: a wake stored after the summary completes is the next test's ordering.
    await api("POST", `/session/${session.id}/prompt_async`, { agent: "nurel", parts: [{ type: "text", text: "Team wake: task finished." }] })
    await until(async () => (await messages()).some((message) => message.info.role === "user"
      && message.parts.some((part) => part.type === "text" && part.text === "Team wake: task finished.")), "wake stored while the retry summary is held")
    releaseRetry.resolve()
    await until(async () => (await messages()).some((message) => message.info.role === "assistant" && !transcript.isSummary(message.info)
      && message.parts.some((part) => part.type === "text" && part.text === "Continued after summary.")), "post-retry reply answering queued wake")
    await setTimeout(1000)
    const ended = await messages()
    const postRetryReplies = ended.filter((message) => message.info.role === "assistant" && !transcript.isSummary(message.info)
      && message.parts.some((part) => part.type === "text" && part.text !== "First turn done near context limit."))
    assert.equal(postRetryReplies.length, 1, `queued wake answered once after retry; chats=${JSON.stringify(chats)}`)
    const continued = bodies.find((body) => body.kind === "continued")
    assert.ok(JSON.stringify(continued?.messages).includes("Team wake: task finished."), "queued wake text reached the post-retry model turn")
    assert.ok(!JSON.stringify(continued?.messages).includes("First turn done near context limit."), "old history dropped by the harness retry")
    assert.ok(!ended.some((message) => message.info.error?.data?.message?.includes("Coordinator summary does not answer a compaction user")), "no refusal error")
  })
})

test("installed runtime: (iii-b) a wake stored only after the harness retry's summary completes is answered once, on the compacted history", { skip: !executable, timeout: 120000 }, (t) => {
  const nudgeHeld = Promise.withResolvers()
  const releaseNudge = Promise.withResolvers()
  // The runtime gives no hook to delay a wake's storage, so the test orders it: the retry summary
  // completes and NurelCode's continue after it is in flight (held here) before the wake is posted.
  return withCoordinatorServer(t, { emptySummaries: 2, onNudge: async () => {
    nudgeHeld.resolve()
    await releaseNudge.promise
  } }, async ({ api, until, session, chats, bodies }) => {
    const messages = () => api("GET", `/session/${session.id}/message`)
    const wakeText = "Team wake: task finished."
    const isWake = (message) => message.info.role === "user" && message.parts.some((part) => part.type === "text" && part.text === wakeText)
    const isOkSummary = (message) => transcript.isSummary(message.info) && message.info.finish === "stop" && !message.info.error
    const isFinishedReply = (message) => message.info.role === "assistant" && !transcript.isSummary(message.info) && message.info.finish === "stop"
    await api("POST", `/session/${session.id}/prompt_async`, { agent: "nurel", parts: [{ type: "text", text: "Start work." }] })
    await nudgeHeld.promise
    await until(async () => (await messages()).some(isOkSummary), "harness retry summary stored")
    await api("POST", `/session/${session.id}/prompt_async`, { agent: "nurel", parts: [{ type: "text", text: wakeText }] })
    await until(async () => (await messages()).some(isWake), "wake stored after the retry summary")
    releaseNudge.resolve()
    await until(async () => {
      const list = await messages()
      const wakeAt = list.findIndex(isWake)
      return wakeAt >= 0 && list.slice(wakeAt + 1).some(isFinishedReply)
    }, "reply after the late wake")
    await setTimeout(1000)
    const ended = await messages()
    const summaryAt = ended.findIndex(isOkSummary)
    const wakeAt = ended.findIndex(isWake)
    const summary = ended[summaryAt]
    const wake = ended[wakeAt]
    assert.ok(summaryAt < wakeAt && wake.info.time.created >= summary.info.time.completed, "the wake was stored after the retry summary completed")
    const afterSummary = ended.slice(summaryAt + 1)
    const nudge = afterSummary.find((message) => message.info.role === "user" && message.parts.some((part) => part.type === "text" && part.text === COMPACTED_NUDGE))
    assert.deepEqual(afterSummary.filter(isFinishedReply).map((message) => message.parts.find((part) => part.type === "text")?.text),
      ["Continued after compaction.", "Handled the wake notice."], `the continue and the wake answered once each; chats=${JSON.stringify(chats)}`)
    const wakeReplies = ended.slice(wakeAt + 1).filter(isFinishedReply)
    assert.equal(wakeReplies.length, 1, "the late wake answered exactly once")
    const continuations = afterSummary.filter((message) => message.info.role === "user" && transcript.isContinuation(message)).map((message) => message.info.id)
    assert.ok([wake.info.id, ...continuations].includes(wakeReplies[0].info.parentID), `the wake's reply answers it, or a continuation after the summary; parent=${wakeReplies[0].info.parentID}`)
    assert.ok(nudge && ended.some((message) => isFinishedReply(message) && message.info.parentID === nudge.info.id), "NurelCode's continue after the summary was answered on its own")
    const wakeBodies = bodies.filter((body) => body.kind !== "summary" && JSON.stringify(body.messages).includes(wakeText))
    assert.equal(wakeBodies.length, 1, "the wake text reached one model turn")
    assert.ok(JSON.stringify(wakeBodies[0].messages.findLast((message) => message.role === "user")).includes(wakeText), "the wake was that request's last user input")
    assert.ok(!JSON.stringify(wakeBodies[0].messages).includes("First turn done near context limit."), "old history dropped by the harness retry")
    assert.ok(!ended.some((message) => message.info.error?.data?.message?.includes("Coordinator summary does not answer a compaction user")), "no refusal error")
  })
})

test("installed runtime: concurrent wake with summarizeSession ends cleanly whichever way the race lands", { skip: !executable, timeout: 120000 }, (t) =>
  withCoordinatorServer(t, { emptySummaries: 0 }, async ({ api, until, session, bodies }) => {
    const messages = () => api("GET", `/session/${session.id}/message`)
    const wakeText = "Team wake: raced with marker."
    const isFinishedReply = (message) => message.info.role === "assistant" && !transcript.isSummary(message.info) && message.info.finish === "stop"
    await api("POST", `/session/${session.id}/prompt_async`, { agent: "nurel", parts: [{ type: "text", text: "Team wake: warmup." }] })
    await until(async () => (await messages()).some((message) => message.parts.some((part) => part.type === "text" && part.text === "Handled the wake notice.")), "warmup turn")
    const warmup = (await messages())[0]
    await Promise.all([
      api("POST", `/session/${session.id}/summarize`, { providerID: warmup.info.model.providerID, modelID: warmup.info.model.modelID, auto: true }),
      api("POST", `/session/${session.id}/prompt_async`, { agent: "nurel", parts: [{ type: "text", text: wakeText }] }),
    ])
    await until(async () => {
      const list = await messages()
      const markerAt = list.findIndex((message) => transcript.isAutoCompaction(message))
      const wakeAt = list.findIndex((message) => message.info.role === "user" && message.parts.some((part) => part.type === "text" && part.text === wakeText))
      const summaryAt = list.findIndex((message) => transcript.isSummary(message.info) && message.info.finish === "stop")
      if (markerAt < 0 || wakeAt < 0 || summaryAt < 0) return false
      return list.slice(Math.max(wakeAt, summaryAt) + 1).some(isFinishedReply)
    }, "concurrent summarizeSession and raced wake to both complete")
    await setTimeout(1000)
    const ended = await messages()
    const markerAt = ended.findIndex((message) => transcript.isAutoCompaction(message))
    const wakeAt = ended.findIndex((message) => message.info.role === "user" && message.parts.some((part) => part.type === "text" && part.text === wakeText))
    const marker = ended[markerAt]
    const wake = ended[wakeAt]
    const summary = ended.find((message) => transcript.isSummary(message.info))
    assert.ok(marker && wake && summary, "marker, raced wake, and summary are stored")
    const shape = summary.info.parentID === wake.info.id ? "wake-parented"
      : summary.info.parentID === marker.info.id ? "marker-parented" : `unexpected:${summary.info.parentID}`
    t.diagnostic(`concurrent race observed: ${shape}`)
    assert.ok(shape === "wake-parented" || shape === "marker-parented", `expected marker-parented or wake-parented summary, saw ${shape}`)
    assert.equal(summary.info.finish, "stop", `summary finished cleanly (${shape})`)
    assert.equal(summary.info.error, undefined, `summary had no error (${shape})`)
    assert.ok(!ended.some((message) => message.info.error?.data?.message?.includes("Coordinator summary does not answer a compaction user")), `no coordinator summary refusal (${shape})`)
    const wakeBodies = bodies.filter((body) => body.kind !== "summary" && JSON.stringify(body.messages).includes(wakeText))
    assert.equal(wakeBodies.length, 1, `raced wake text reached a non-summary model turn once (${shape})`)
    const wakeReplies = wakeAt < markerAt
      ? ended.slice(wakeAt + 1, markerAt).filter(isFinishedReply)
      : ended.slice(wakeAt + 1).filter(isFinishedReply)
    assert.equal(wakeReplies.length, 1, `raced wake answered exactly once (${shape})`)
  }))

test("installed runtime: (S20.2 deterministic) wake stored after a pending compaction marker while a turn is in flight produces a wake-parented summary with no prior failure and recovers cleanly", { skip: !executable, timeout: 120000 }, (t) => {
  const turnHeld = Promise.withResolvers()
  const releaseTurn = Promise.withResolvers()
  return withCoordinatorServer(t, { emptySummaries: 0, onTurn: async (kind, body) => {
    if (kind === "wake" && JSON.stringify(body.messages.at(-1)).includes("Team wake: holding turn.")) {
      turnHeld.resolve()
      await releaseTurn.promise
    }
  } }, async ({ api, until, session, bodies }) => {
    const messages = () => api("GET", `/session/${session.id}/message`)
    const wakeText = "Team wake: deterministic after marker."
    const isFinishedReply = (message) => message.info.role === "assistant" && !transcript.isSummary(message.info) && message.info.finish === "stop"
    // Hold an ordinary low-usage turn in flight so its assistant row predates both the compaction
    // marker and the later wake; once it finishes, the runtime's selector deterministically runs
    // the pending marker with parentID set to the wake and zero failed summaries before it.
    await api("POST", `/session/${session.id}/prompt_async`, { agent: "nurel", parts: [{ type: "text", text: "Team wake: holding turn." }] })
    await turnHeld.promise
    const holding = (await messages())[0]
    const summarizing = api("POST", `/session/${session.id}/summarize`, { providerID: holding.info.model.providerID, modelID: holding.info.model.modelID, auto: true })
    await until(async () => (await messages()).some((message) => transcript.isAutoCompaction(message)), "compaction marker stored while turn is in flight")
    await api("POST", `/session/${session.id}/prompt_async`, { agent: "nurel", parts: [{ type: "text", text: wakeText }] })
    await until(async () => {
      const list = await messages()
      const markerAt = list.findIndex((message) => transcript.isAutoCompaction(message))
      return markerAt >= 0 && list.slice(markerAt + 1).some((message) => message.info.role === "user" && message.parts.some((part) => part.type === "text" && part.text === wakeText))
    }, "wake stored after pending compaction marker")
    releaseTurn.resolve()
    await summarizing
    await until(async () => {
      const list = await messages()
      const wakeAt = list.findIndex((message) => message.info.role === "user" && message.parts.some((part) => part.type === "text" && part.text === wakeText))
      return wakeAt >= 0 && list.slice(wakeAt + 1).some(isFinishedReply)
    }, "completed reply after deterministic wake-parented summary")
    await setTimeout(1000)
    const ended = await messages()
    const wakeAt = ended.findIndex((message) => message.info.role === "user" && message.parts.some((part) => part.type === "text" && part.text === wakeText))
    const wake = ended[wakeAt]
    const summaries = ended.filter((message) => transcript.isSummary(message.info))
    assert.equal(summaries.length, 1, "one summary, with zero failed summaries before it")
    assert.equal(summaries[0].info.parentID, wake.info.id, "deterministically produced a wake-parented summary without any failed summary")
    assert.equal(summaries[0].info.finish, "stop")
    assert.equal(summaries[0].info.error, undefined)
    assert.ok(!ended.some((message) => message.info.error?.data?.message?.includes("Coordinator summary does not answer a compaction user")), "no coordinator summary refusal")
    const wakeBodies = bodies.filter((body) => body.kind !== "summary" && JSON.stringify(body.messages).includes(wakeText))
    assert.equal(wakeBodies.length, 1, "wake text reached the post-summary model turn once")
    assert.equal(ended.slice(wakeAt + 1).filter(isFinishedReply).length, 1, "wake answered exactly once")
  })
})
