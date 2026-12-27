import { test } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { EngineError, pluginModules, RUNTIME, runtimePackages, sessionInfo } from "../src/engine/index.js"
import { tuiRuntime } from "../src/engine/ui.js"

test("server metadata is owned, scoped, immediate and uncached", async () => {
  const native = { id: "ses_one", title: "Title", parentID: "ses_parent", time: { created: 1, updated: 2, compacting: 3 }, private: {} }
  const pending = Promise.withResolvers()
  const calls = []
  const controller = new AbortController()
  const options = { directory: "/original", signal: controller.signal }
  const client = { session: { get(request) { assert.equal(this, client.session); calls.push(request); return pending.promise } } }
  const result = sessionInfo(client, "ses_one", options)
  assert.equal(calls.length, 1)
  options.directory = "/later"
  options.signal = undefined
  pending.resolve({ data: native })
  const info = await result
  assert.deepEqual(calls[0], { path: { id: "ses_one" }, query: { directory: "/original" }, signal: controller.signal })
  assert.deepEqual(info, { id: "ses_one", title: "Title", parentID: "ses_parent", updatedAt: 2, createdAt: 1, compacting: true })
  assert.ok(Object.isFrozen(info))
  native.title = "Later"
  native.time.created = 4
  assert.equal(info.title, "Title")
  assert.equal(info.createdAt, 1)
  assert.equal((await sessionInfo(client, "ses_one")).createdAt, 4)
  assert.equal(calls.length, 2)
})

test("invalid server metadata cannot start a request or escape as an owned snapshot", async () => {
  const client = { session: { get: () => assert.fail("invalid input cannot start a request") } }
  for (const [id, options] of [[undefined], [""], ["ses\0one"], ["ses_one", { directory: 1 }], ["ses_one", { directory: "bad\0path" }]])
    await assert.rejects(sessionInfo(client, id, options), { operation: "session.info", code: "invalid_input" })
  await assert.rejects(sessionInfo({}, "ses_one"), { operation: "session.info", code: "unsupported_operation" })
  for (const data of [null, [], { id: "ses_other" }, { id: "ses_one", parentID: 1 }, { id: "ses_one", time: null },
    ...["created", "compacting"].flatMap((field) => [-1, Infinity, null, "1"].map((value) => ({ id: "ses_one", time: { [field]: value } })))])
    await assert.rejects(sessionInfo({ session: { get: () => ({ data }) } }, "ses_one"),
      (error) => error instanceof EngineError && error.code === "invalid_response" && error.operation === "session.info" && error.sessionID === "ses_one")
})

test("server metadata defaults and cancellation preserve the caller's ownership", async () => {
  assert.deepEqual(await sessionInfo({ session: { get: () => ({ data: { id: "ses_one", parentID: null, time: { compacting: 0 } } }) } }, "ses_one"),
    { id: "ses_one", title: undefined, parentID: undefined, updatedAt: undefined, createdAt: undefined, compacting: false })
  const stopped = new AbortController()
  const reason = new Error("metadata stopped")
  stopped.abort(reason)
  await assert.rejects(sessionInfo({ session: { get: () => assert.fail("pre-aborted request") } }, "ses_one", { signal: stopped.signal }),
    (error) => error.code === "aborted" && error.cause === reason)
  const pending = Promise.withResolvers()
  const controller = new AbortController()
  const result = sessionInfo({ session: { get: () => pending.promise } }, "ses_one", { signal: controller.signal })
  controller.abort(reason)
  pending.resolve({ data: { id: "ses_one" } })
  await assert.rejects(result, (error) => error.code === "aborted" && error.cause === reason)
})

test("scoped metadata errors cannot attribute another request's absence to this session or override cancellation", async () => {
  for (const foreign of [
    new EngineError("Another session is missing", { operation: "session.info", sessionID: "ses_other", code: "not_found", status: 404 }),
    new EngineError("Another operation failed", { operation: "project.diff", code: "not_found", status: 404 }),
  ]) {
    await assert.rejects(sessionInfo({ session: { get() { throw foreign } } }, "ses_one"),
      (error) => error instanceof EngineError && error.operation === "session.info" && error.sessionID === "ses_one"
        && error.code === "request_failed" && error.status === undefined && error.cause === foreign)
    const controller = new AbortController()
    const pending = Promise.withResolvers()
    const result = sessionInfo({ session: { get: () => pending.promise } }, "ses_one", { signal: controller.signal })
    const reason = new Error("caller cancelled its own metadata read")
    controller.abort(reason)
    pending.reject(foreign)
    await assert.rejects(result, (error) => error.code === "aborted" && error.sessionID === "ses_one" && error.cause === reason)
  }
})

test("the real server and UI SDK forms share metadata/error/cancellation semantics", async (t) => {
  const modules = await pluginModules(process.env.NURELCODE_TEST_PLUGIN_MODULES ? [process.env.NURELCODE_TEST_PLUGIN_MODULES] : undefined)
  assert.ok(modules, "the pinned runtime's plugin API and SDK must be installed")
  const sdk = path.join(modules, runtimePackages(RUNTIME.version).sdkPackage)
  const manifest = JSON.parse(await readFile(path.join(sdk, "package.json"), "utf8"))
  for (const form of ["server", "UI"]) {
    const { createOpencodeClient } = await import(pathToFileURL(path.join(sdk, manifest.exports[form === "server" ? "./client" : "./v2/client"].import)).href)
    const reader = (url, t) => {
      const client = createOpencodeClient({ baseUrl: url })
      const events = new EventEmitter()
      const disposers = []
      t.after(() => disposers.forEach((dispose) => dispose()))
      return form === "server" ? (options) => sessionInfo(client, "ses_one", options)
        : tuiRuntime({ app: { version: RUNTIME.version }, keymap: {}, renderer: new EventEmitter(), client,
          event: { on(name, listener) { events.on(name, listener); return () => events.off(name, listener) } },
          lifecycle: { onDispose(dispose) { disposers.push(dispose) } },
        }).sessions.info.bind(null, "ses_one")
    }
    await t.test(`${form}: successful owned metadata`, async (t) => {
      const requests = []
      const server = createServer((request, response) => {
        requests.push(new URL(request.url, "http://localhost"))
        response.writeHead(200, { "Content-Type": "application/json" })
        response.end(JSON.stringify({ id: "ses_one", title: "Title", parentID: "ses_parent", time: { created: 1, updated: 2, compacting: 3 }, private: {} }))
      })
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
      t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections() }))
      const info = await reader(`http://127.0.0.1:${server.address().port}`, t)({ directory: "/private/metadata-fixture" })
      assert.deepEqual(info, { id: "ses_one", title: "Title", parentID: "ses_parent", updatedAt: 2, ...form === "server" ? { createdAt: 1, compacting: true } : {} })
      assert.ok(Object.isFrozen(info))
      assert.equal(requests[0].pathname, "/session/ses_one")
      assert.equal(requests[0].searchParams.get("directory"), "/private/metadata-fixture")
    })
    for (const status of [404, 503]) await t.test(`${form}: HTTP ${status}`, async (t) => {
      const server = createServer((_request, response) => {
        response.writeHead(status, { "Content-Type": "application/json" })
        response.end(JSON.stringify({ name: "FixtureUnavailable" }))
      })
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
      t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections() }))
      await assert.rejects(reader(`http://127.0.0.1:${server.address().port}`, t)(),
        (error) => error instanceof EngineError && error.status === status && error.operation === "session.info" && error.code === (status === 404 ? "not_found" : "request_failed"))
    })
    for (const phase of ["headers", "body"]) await t.test(`${form}: cancellation during ${phase}`, { timeout: 5000 }, async (t) => {
      const arrived = Promise.withResolvers()
      const closed = Promise.withResolvers()
      const controller = new AbortController()
      t.after(() => controller.abort())
      const server = createServer((_request, response) => {
        response.once("close", () => closed.resolve())
        if (phase === "body") { response.writeHead(200, { "Content-Type": "application/json" }); response.write("{") }
        arrived.resolve()
      })
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
      t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections() }))
      const reason = new Error("caller stopped metadata")
      const result = assert.rejects(reader(`http://127.0.0.1:${server.address().port}`, t)({ signal: controller.signal }),
        (error) => error instanceof EngineError && error.code === "aborted" && error.cause === reason)
      await arrived.promise
      controller.abort(reason)
      await result
      await closed.promise
    })
  }
})
