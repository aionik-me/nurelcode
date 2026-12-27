import { test } from "node:test"
import { setImmediate, setTimeout } from "node:timers"
import assert from "node:assert/strict"
import { createFailureProbe, EXPECTATIONS, useRuntime } from "../src/engine/index.js"
import { failureKinds } from "../src/runtime-verify.js"

// The SDK responses here are explicit boundary fixtures. They exercise the producer and
// strict grader; only running runtime verify on a candidate measures its real error shapes.
async function observedFailures(options = {}) {
  useRuntime("1.19.4")
  const records = []
  const streams = new Map()
  const aborted = []
  const acknowledgement = Promise.withResolvers()
  const client = {
    session: {
      async create(request) {
        const mode = request.body.title.split(": ").at(-1)
        return { data: { id: `ses_${mode}`, parentID: request.body.parentID, directory: request.query.directory } }
      },
      async prompt(request) {
        const mode = request.path.id.slice(4)
        const controller = new AbortController()
        streams.set(request.path.id, controller)
        const output = { headers: {} }
        probe.headers({ agent: request.body.agent, sessionID: request.path.id }, output)
        const response = await probe.respond("https://probe.invalid/v1/chat/completions", { headers: output.headers, signal: controller.signal })
        assert.equal(response.status, mode === "overflow" ? 400 : mode === "api" ? 500 : 200)
        if (mode === "overflow" || mode === "api") {
          assert.equal(response.headers.get("retry-after-ms"), "1")
          assert.match((await response.json()).error.message, mode === "overflow" ? /context size/ : /server error/)
        }
        if (mode === "filtered") assert.match(await response.text(), /"finish_reason":"content_filter"/)
        if (mode === "aborted") {
          const reader = response.body.getReader()
          assert.match(new TextDecoder().decode((await reader.read()).value), /NurelCode failure probe output/)
          await probe.onEvent({ event: { type: "message.part.updated", properties: { part: { type: "text", sessionID: "ses_unrelated", text: "NurelCode failure probe output" } } } })
          assert.equal(controller.signal.aborted, false)
          if (options.deltaEvents) {
            await probe.onEvent({ event: { type: "message.part.updated", properties: { part: {
              id: "prt_aborted", messageID: "msg_aborted", sessionID: request.path.id, type: "text", text: "",
            } } } })
            if (options.noiseEvents) {
              const base = { sessionID: request.path.id, messageID: "msg_aborted", partID: "prt_aborted", field: "text", delta: "NurelCode failure probe output" }
              for (const changed of [{ sessionID: "ses_foreign" }, { messageID: "msg_foreign" }, { partID: "prt_unknown" }, { field: "metadata" }, { delta: null }]) {
                await probe.onEvent({ event: { type: "message.part.delta", properties: { ...base, ...changed } } })
                assert.equal(records.some((entry) => entry.type === "failure-output"), false)
              }
              for (const [id, type, delta] of [["prt_reasoning", "reasoning", base.delta], ["prt_left", "text", "NurelCode failure "], ["prt_right", "text", "probe output"],
                ["prt_large", "text", "wrong".repeat(10000)]]) {
                await probe.onEvent({ event: { type: "message.part.updated", properties: { part: { id, messageID: "msg_aborted", sessionID: request.path.id, type, text: "" } } } })
                await probe.onEvent({ event: { type: "message.part.delta", properties: { ...base, partID: id, delta } } })
                assert.equal(records.some((entry) => entry.type === "failure-output"), false, "reasoning, split parts and nonmatching prefixes are not the probe output")
              }
              assert.equal(controller.signal.aborted, false)
            }
            for (const delta of ["NurelCode failure ", "probe output"]) await probe.onEvent({ event: { type: "message.part.delta", properties: {
              sessionID: request.path.id, messageID: "msg_aborted", partID: "prt_aborted", field: "text", delta,
            } } })
          }
          if (!options.deltaEvents) await probe.onEvent({ event: { type: "message.part.updated", properties: { part: { id: "prt_aborted", messageID: "msg_aborted", type: "text", sessionID: request.path.id, text: "NurelCode failure probe output" } } } })
          if (options.noiseEvents) await probe.onEvent({ event: { type: "message.part.updated", properties: { part: {
            id: "prt_aborted", messageID: "msg_aborted", sessionID: request.path.id, type: "text", text: "NurelCode failure probe output",
          } } } })
          await assert.rejects(reader.read(), { name: "AbortError" })
          if (options.joinAcknowledgement) setTimeout(() => acknowledgement.resolve({ data: true }), 5)
        }
        const names = { aborted: "MessageAbortedError", overflow: "ContextOverflowError", api: "APIError", filtered: "ContentFilterError" }
        return { data: { info: { id: `msg_${mode}`, role: "assistant", sessionID: request.path.id, time: { completed: 1 },
          error: { name: names[mode], data: mode === "api" ? { statusCode: 500 } : {} } } } }
      },
      async abort(request) {
        aborted.push(request.path.id)
        streams.get(request.path.id)?.abort(new DOMException("Aborted", "AbortError"))
        if (options.joinAcknowledgement) return acknowledgement.promise
        if (options.stuckAcknowledgement) return new Promise(() => {})
        return { data: options.abortResult ?? true }
      },
    },
  }
  const probe = createFailureProbe({ client, directory: "/private-probe" }, (record) => records.push(record), { timeoutMs: options.timeoutMs, abortTimeoutMs: options.abortTimeoutMs })
  assert.equal(await probe.respond("https://probe.invalid/v1/chat/completions", {}), undefined, "ordinary provider requests pass through")
  await probe.run({ sessionID: "ses_main" })
  await probe.run({ sessionID: "ses_main" })
  assert.equal(records.filter((entry) => entry.type === "failure-target").length, 4, "the controller runs once")
  if (options.lateEvents) {
    await probe.onEvent({ event: { type: "message.part.updated", properties: { part: {
      id: "prt_aborted", messageID: "msg_aborted", sessionID: "ses_aborted", type: "text", text: "NurelCode failure probe output",
    } } } })
    await new Promise((resolve) => setImmediate(resolve))
  }
  return { main: "ses_main", probe: records, aborted }
}

test("C11 uses four owned child sessions and classifies their stored SDK errors", async () => {
  const observed = await observedFailures()
  assert.deepEqual(failureKinds(observed), { ok: true, detail: "4 stored failure kinds: aborted after output, overflow, api (500), filtered" })
  assert.deepEqual(observed.probe.filter((entry) => entry.type === "failure-abort").map((entry) => entry.sessionID), ["ses_aborted"])
})

test("C11 observes text deltas after an empty stored text part, before aborting its owned child", async (t) => {
  const observed = await observedFailures({ deltaEvents: true, timeoutMs: 30 })
  const result = failureKinds(observed)
  t.diagnostic(JSON.stringify({ result, phases: observed.probe.filter((entry) => entry.case === "aborted") }))
  assert.equal(result.ok, true, result.detail)
  assert.equal(observed.probe.filter((entry) => entry.type === "failure-output").length, 1)
  assert.equal(observed.probe.find((entry) => entry.type === "failure-abort").accepted, true)
})

test("C11 ignores foreign, unannounced, reasoning, wrong-field and cross-part deltas and aborts once", async () => {
  const observed = await observedFailures({ deltaEvents: true, noiseEvents: true, lateEvents: true, timeoutMs: 100 })
  assert.equal(failureKinds(observed).ok, true)
  assert.deepEqual(observed.aborted, ["ses_aborted"])
  assert.equal(observed.probe.filter((entry) => entry.type === "failure-output").length, 1)
  assert.equal(observed.probe.find((entry) => entry.type === "failure-output").via, "delta")
  assert.equal(EXPECTATIONS.eventStream.events.includes("message.part.delta"), false, "general session watchers do not gain token traffic")
})

test("C11 event delivery returns before an abort acknowledgement that needs the prompt to settle", async () => {
  const observed = await observedFailures({ deltaEvents: true, joinAcknowledgement: true, timeoutMs: 300, abortTimeoutMs: 100 })
  assert.equal(failureKinds(observed).ok, true)
  const output = observed.probe.findIndex((entry) => entry.type === "failure-output")
  const aborted = observed.probe.findIndex((entry) => entry.type === "failure-abort" && entry.accepted === true)
  const result = observed.probe.findIndex((entry) => entry.type === "failure-result" && entry.case === "aborted")
  assert.ok(output < aborted && aborted < result, "the acknowledgement is joined before the stored result is graded")
})

test("C11 bounds a noncooperative abort acknowledgement and refuses its incomplete proof", async () => {
  const observed = await observedFailures({ deltaEvents: true, stuckAcknowledgement: true, timeoutMs: 300, abortTimeoutMs: 10 })
  assert.equal(observed.probe.find((entry) => entry.type === "failure-abort").accepted, false)
  assert.equal(failureKinds(observed).ok, false)
})

test("C11 refuses a false abort response even when the stored fixture error says aborted", async () => {
  const observed = await observedFailures({ abortResult: false })
  assert.equal(observed.probe.find((entry) => entry.type === "failure-abort").accepted, false)
  assert.equal(failureKinds(observed).ok, false)
})

test("C11 refuses missing, mismatched and unfinished native evidence", async (t) => {
  const observed = await observedFailures()
  const result = (copy, mode) => copy.probe.find((entry) => entry.type === "failure-result" && entry.case === mode)
  const mutations = [
    ["missing case", (copy) => { copy.probe = copy.probe.filter((entry) => entry.case !== "filtered") }],
    ["foreign parent", (copy) => { copy.probe.find((entry) => entry.type === "failure-target").parentID = "ses_elsewhere" }],
    ["reused child", (copy) => { copy.probe.find((entry) => entry.type === "failure-target" && entry.case === "filtered").sessionID = "ses_api" }],
    ["request for another session", (copy) => { copy.probe.find((entry) => entry.type === "failure-request").sessionID = "ses_elsewhere" }],
    ["wrong HTTP failure", (copy) => { copy.probe.find((entry) => entry.type === "failure-request" && entry.case === "api").status = 400 }],
    ["SDK result for another session", (copy) => { result(copy, "api").info.sessionID = "ses_elsewhere" }],
    ["unfinished SDK assistant", (copy) => { result(copy, "api").info.time = {} }],
    ["non-assistant SDK result", (copy) => { result(copy, "api").info.role = "user" }],
    ["unknown native error name", (copy) => { result(copy, "api").info.error.name = "ChangedRuntimeError" }],
    ["wrong native HTTP status", (copy) => { result(copy, "api").info.error.data.statusCode = 400 }],
    ["no streamed output", (copy) => { copy.probe = copy.probe.filter((entry) => entry.type !== "failure-output") }],
    ["abort refused", (copy) => { copy.probe.find((entry) => entry.type === "failure-abort").accepted = false }],
    ["output after abort", (copy) => { copy.probe.push(copy.probe.splice(copy.probe.findIndex((entry) => entry.type === "failure-output"), 1)[0]) }],
    ["unknown case", (copy) => { copy.probe.push({ type: "failure-result", case: "unknown" }) }],
    ["duplicate result", (copy) => { copy.probe.push(structuredClone(result(copy, "api"))) }],
  ]
  for (const [name, mutate] of mutations) await t.test(name, () => {
    const copy = structuredClone(observed)
    mutate(copy)
    assert.equal(failureKinds(copy).ok, false)
  })
})

test("C11 refuses an incorrectly bound child before prompting it", async () => {
  const records = []
  const called = []
  const probe = createFailureProbe({ directory: "/private-probe", client: { session: {
    async create() { return { data: { id: "ses_wrong", parentID: "ses_main", directory: "/another-project" } } },
    async prompt() { called.push("prompt") },
    async abort() { called.push("abort") },
  } } }, (record) => records.push(record))
  await probe.run({ sessionID: "ses_main" })
  assert.deepEqual(called, [], "an unbound response cannot authorize a prompt or abort")
  assert.equal(records.filter((entry) => entry.type === "failure-probe-error").length, Object.keys(EXPECTATIONS.failures).length)
  assert.equal(failureKinds({ main: "ses_main", probe: records }).ok, false)
})

test("C11 refuses non-string child identities before any prompt or abort", async () => {
  const records = []
  await createFailureProbe({ directory: "/private-probe", client: { session: {
    async create(request) { return { data: { id: 123, parentID: request.body.parentID, directory: "/private-probe" } } },
    prompt() { assert.fail("an invalid identity cannot receive a prompt") },
    abort() { assert.fail("an invalid identity never grants abort authority") },
  } } }, (entry) => records.push(entry)).run({ sessionID: "ses_main" })
  assert.equal(records.filter((entry) => entry.type === "failure-target").length, 0)
  assert.equal(records.filter((entry) => entry.type === "failure-probe-error").length, 4)
})

test("C11 bounds a stuck owned prompt and requests its abort", async () => {
  const records = []
  const aborted = []
  const probe = createFailureProbe({ directory: "/private-probe", client: { session: {
    async create(request) { return { data: { id: `ses_${request.body.title.split(": ").at(-1)}`, parentID: "ses_main", directory: "/private-probe" } } },
    prompt() { return new Promise(() => {}) },
    async abort(request) { aborted.push(request.path.id); return { data: true } },
  } } }, (record) => records.push(record), { timeoutMs: 10 })
  await probe.run({ sessionID: "ses_main" })
  assert.deepEqual(aborted, ["ses_aborted", "ses_overflow", "ses_api", "ses_filtered"])
  assert.ok(records.filter((entry) => entry.type === "failure-probe-error").every((entry) => /timed out/.test(entry.detail)))
  assert.equal(failureKinds({ main: "ses_main", probe: records }).ok, false)
})

test("C11 aborts its owned child when the SDK result names a different session", async () => {
  const records = []
  const aborted = []
  const probe = createFailureProbe({ directory: "/private-probe", client: { session: {
    async create(request) { return { data: { id: `ses_${request.body.title.split(": ").at(-1)}`, parentID: "ses_main", directory: "/private-probe" } } },
    async prompt() { return { data: { info: { role: "assistant", id: "msg_foreign", sessionID: "ses_foreign", time: { completed: 1 } } } } },
    async abort(request) { aborted.push(request.path.id); return { data: true } },
  } } }, (record) => records.push(record))
  await probe.run({ sessionID: "ses_main" })
  assert.deepEqual(aborted, ["ses_aborted", "ses_overflow", "ses_api", "ses_filtered"])
  assert.ok(records.filter((entry) => entry.type === "failure-probe-error").every((entry) => /bound completed assistant/.test(entry.detail)))
  assert.equal(failureKinds({ main: "ses_main", probe: records }).ok, false)
})
