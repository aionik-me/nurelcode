import { test } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { channelProbe, EXPECTATIONS, useRuntime } from "../src/engine/index.js"
import { createUIChannelProbe, tuiRuntime } from "../src/engine/ui.js"
import { channelContract } from "../src/runtime-verify.js"

// SDK/event boundary fixtures exercise both real adapter halves and the real
// hidden-session request helper. Only the owner's existing Native TUI probe can
// prove delivery across runtime workers and what the terminal actually draws.
async function observedChannel(options = {}) {
  useRuntime(options.version ?? "1.19.4")
  const directory = path.join(path.sep, "private", "channel-probe")
  const nonce = "b84c1cb7-d4ef-4974-ac25-23815ff7a6f2"
  const records = []
  const calls = []
  const listeners = new Map()
  const sessions = new Map([["ses_main", { id: "ses_main", directory, title: "Main" }]])
  const history = new Map([["ses_main", [{ info: { id: "msg_main", sessionID: "ses_main", role: "user" }, parts: [] }]]])
  const lifetime = new AbortController()
  const emit = (event) => { for (const callback of listeners.get(event.type) ?? []) callback(event) }
  const writeServer = (entry) => records.push({ ...entry, directory, role: "channel" })
  const server = await channelProbe({ directory, client: {
    session: { async get(request) {
      calls.push(["server-get", request])
      if (options.stuckServer) return new Promise(() => {})
      const session = structuredClone(sessions.get(request.path.id))
      if (options.foreignDirectory) session.directory = path.join(directory, "elsewhere")
      return { data: session }
    } },
    tui: {
      async publish(request) {
        calls.push(["publish", request])
        const event = structuredClone(request.body)
        if (options.wrongCommand) event.properties.command += "-foreign"
        emit(event)
        if (options.duplicateCommand) emit(event)
        return { data: !options.publishRejected }
      },
      async showToast(request) {
        calls.push(["toast", request])
        const event = { type: EXPECTATIONS.channel.toastType, properties: structuredClone(request.body) }
        if (options.wrongToast) event.properties.message += "-foreign"
        if (!options.noToast) emit(event)
        return { data: !options.toastRejected }
      },
    },
  } }, writeServer, { channel: nonce, provider: "probe", timeoutMs: options.timeoutMs ?? 1000 })
  const config = { provider: { probe: { options: {} } } }
  server.config(config)
  const api = {
    app: { version: options.version ?? "1.19.4" }, keymap: {}, renderer: {},
    route: { current: { name: "home", params: {} } },
    lifecycle: { signal: lifetime.signal, onDispose() {} },
    event: { on(type, callback) {
      if (options.toastSubscribeFails && type === EXPECTATIONS.channel.toastType) throw new Error("Toast events unavailable")
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(callback)
      return () => listeners.get(type).delete(callback)
    } },
    client: { session: {
      async list(request) {
        calls.push(["list", request])
        return { data: [...sessions.values()].filter((session) => session.title.includes(request.search)) }
      },
      async create(request) {
        calls.push(["create", request])
        const session = { ...request, id: "ses_hidden", directory }
        sessions.set(session.id, session)
        history.set(session.id, [])
        return { data: structuredClone(session) }
      },
      async get(request) { return { data: sessions.get(request.sessionID), response: { status: 200 } } },
      async messages(request) {
        calls.push(["messages", request])
        if (options.stuckRead) return new Promise(() => {})
        return { data: structuredClone(history.get(request.sessionID)) }
      },
      async prompt(request) {
        calls.push(["prompt", request])
        assert.equal(request.noReply, true)
        if (options.inference) await config.provider.probe.options.fetch()
        if (options.storeRequest) {
          history.get(request.sessionID).push({ info: { id: "msg_unhandled" }, parts: request.parts })
          return { data: { info: { id: "msg_unhandled" } } }
        }
        await server["chat.message"]({ sessionID: request.sessionID }, { message: { role: "user" }, parts: request.parts }).catch((error) => {
          assert.equal(error, undefined, "the server refuses this handled request quietly")
        })
        if (options.changeMain) history.get("ses_main")[0].parts.push({ type: "text", text: "polluted" })
        if (options.changeRoute) api.route.current = { name: "session", params: { sessionID: request.sessionID } }
        if (options.hiddenHistory) history.get(request.sessionID).push({ info: { id: "msg_leaked" }, parts: [] })
        return options.opaqueRefusal ? { error: { name: "UnknownError", data: { message: "Unknown error: undefined" } } } : { data: undefined }
      },
    } },
  }
  const rt = tuiRuntime(api)
  assert.equal(rt.profile.known, true, "the channel fixture supplies the measured keymap API")
  const probe = createUIChannelProbe(api, rt, (entry) => records.push(entry),
    { channel: nonce, session: "ses_main", directory, timeoutMs: options.timeoutMs ?? 1000 })
  if (options.disposed) lifetime.abort(new Error("UI lifetime ended"))
  await probe.run()
  probe.dispose()
  await server.dispose()
  const observed = { trace: records, channel: nonce, main: "ses_main", project: directory,
    screens: new Map([["home", { lines: ["PROBE-CHANNEL-DONE"] }]]) }
  options.records?.(observed)
  return { result: channelContract(observed), observed, calls, listeners }
}

test("C23 adapter halves exchange two refused requests, command and toast without chat changes", async (t) => {
  t.after(() => useRuntime(undefined))
  const observed = await observedChannel()
  assert.equal(observed.result.ok, true, observed.result.detail)
  assert.equal(observed.calls.filter(([name]) => name === "create").length, 1, "the second request uses the same hidden session")
  const created = observed.calls.find(([name]) => name === "create")[1]
  assert.deepEqual(created.permission, [{ permission: "*", pattern: "*", action: "deny" }])
  assert.notEqual(created.parentID, "ses_main")
  assert.equal(observed.calls.filter(([name]) => name === "prompt").length, 2)
  assert.equal(observed.calls.filter(([name]) => name === "publish").length, 2)
  for (const [name, request] of observed.calls.filter(([name]) => ["server-get", "publish", "toast"].includes(name))) {
    assert.ok(request.signal instanceof AbortSignal)
    if (name === "server-get") assert.deepEqual(request.query, { directory: observed.observed.project })
  }
  assert.ok([...observed.listeners.values()].every((callbacks) => callbacks.size === 0), "event listeners end with the probe")
})

test("C23 proves a refusal despite the runtime's opaque SDK error", async () => {
  const observed = await observedChannel({ opaqueRefusal: true })
  assert.equal(observed.result.ok, true, observed.result.detail)
  assert.deepEqual(observed.observed.trace.filter((entry) => entry.type === "channel-ui-result").map((entry) => entry.transport), ["error", "error"])
  for (const option of ["noToast", "hiddenHistory", "changeMain"]) {
    const failed = await observedChannel({ opaqueRefusal: true, [option]: true, timeoutMs: 25 })
    assert.equal(failed.result.ok, false, "an SDK error alone cannot prove refusal")
  }
})

for (const option of ["wrongCommand", "wrongToast", "noToast", "publishRejected", "toastRejected", "foreignDirectory", "storeRequest", "changeMain", "changeRoute", "hiddenHistory", "inference", "duplicateCommand", "stuckServer", "stuckRead", "disposed", "toastSubscribeFails"])
  test(`C23 fails closed on ${option} and removes every registered listener`, async () => {
    const observed = await observedChannel({ [option]: true, timeoutMs: 25 })
    assert.equal(observed.result.ok, false, observed.result.detail)
    assert.ok([...observed.listeners.values()].every((callbacks) => callbacks.size === 0))
  })

test("C23 grader rejects missing, duplicate, foreign and reordered channel evidence", async (t) => {
  const good = await observedChannel()
  assert.equal(good.result.ok, true, good.result.detail)
  for (const [name, change] of [
    ["no server", (value) => { value.trace = value.trace.filter((entry) => entry.type !== "channel-server-ready") }],
    ["duplicate delivery", (value) => { value.trace.push(value.trace.find((entry) => entry.type === "channel-ui-command")) }],
    ["stale nonce", (value) => { value.trace[0].nonce = "earlier-probe" }],
    ["different server process", (value) => { value.trace.find((entry) => entry.type === "channel-server-request").pid++ }],
    ["wrong directory", (value) => { value.trace.find((entry) => entry.type === "channel-server-request").directory += "/foreign" }],
    ["no listener disposal", (value) => { value.trace = value.trace.filter((entry) => entry.type !== "channel-ui-disposed") }],
    ["unknown phase", (value) => { value.trace.push({ ...value.trace[0], type: "channel-surprise" }) }],
    ["changed transcript", (value) => { value.trace.find((entry) => entry.type === "channel-ui-result").mainUnchanged = false }],
    ["no refusal", (value) => { value.trace.find((entry) => entry.type === "channel-ui-result").refused = false }],
    ["foreign hidden session", (value) => { value.trace.find((entry) => entry.type === "channel-ui-result").sessionID = "ses_foreign" }],
    ["reordered request", (value) => { const at = value.trace.findIndex((entry) => entry.type === "channel-server-request"); value.trace.push(...value.trace.splice(at, 1)) }],
    ["reordered rounds", (value) => { const second = value.trace.filter((entry) => entry.challenge?.endsWith(":2")); value.trace = value.trace.filter((entry) => !second.includes(entry)); value.trace.splice(2, 0, ...second) }],
    ["no finished screen", (value) => { value.screens.clear() }],
  ]) await t.test(name, () => {
    const value = structuredClone(good.observed)
    change(value)
    assert.equal(channelContract(value).ok, false)
  })
})
