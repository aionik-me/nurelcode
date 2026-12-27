import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { idleSessionStatus, pendingAsks } from "../src/engine/index.js"

test("backend asks: the legacy bound transport retains its headers, directory and cancellation on real routes", async (t) => {
  const seen = []
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://fixture")
    seen.push({ route: url.pathname, directory: url.searchParams.get("directory"), authorization: request.headers.authorization })
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify(url.pathname === "/permission" ? [{ id: "permission_one", sessionID: "ses_main" }] : []))
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)) })
  const controller = new AbortController()
  const client = { _client: { async get(request) {
    assert.equal(request.signal, controller.signal)
    const reply = await fetch(`http://127.0.0.1:${server.address().port}${request.url}?${new URLSearchParams(request.query)}`,
      { signal: request.signal, headers: { authorization: "fixture-bound-header" } })
    return { data: await reply.json() }
  } } }
  assert.deepEqual(await pendingAsks(client, { directory: "/owned/project", signal: controller.signal }),
    { permissions: [{ id: "permission_one", sessionID: "ses_main" }], questions: [] })
  assert.deepEqual(seen.toSorted((a, b) => a.route.localeCompare(b.route)), ["/permission", "/question"].map((route) =>
    ({ route, directory: "/owned/project", authorization: "fixture-bound-header" })))
})

test("backend asks: v2 uses flat public parameters and options", async () => {
  const controller = new AbortController()
  const list = async (parameters, options) => {
    assert.deepEqual(parameters, { directory: "/owned/project" })
    assert.equal(options.signal, controller.signal)
    return { data: [] }
  }
  assert.deepEqual(await pendingAsks({ permission: { list }, question: { list } }, { directory: "/owned/project", signal: controller.signal }),
    { permissions: [], questions: [] })
})

test("backend asks: missing, refused, malformed or unreadable lists remain unknown", async () => {
  assert.equal(await pendingAsks({}, { directory: "/owned/project" }), undefined)
  for (const reply of [{ error: { message: "unavailable" } }, { data: null }, { data: {} }, { data: [{}] }]) {
    assert.equal(await pendingAsks({ permission: { list: async () => reply }, question: { list: async () => ({ data: [] }) } },
      { directory: "/owned/project" }), undefined)
  }
})

test("backend idle status: a successful table omits idle sessions; unknown observations and explicit busy entries never count as idle", () => {
  assert.equal(idleSessionStatus({}, "ses_main"), true)
  assert.equal(idleSessionStatus({ ses_main: { type: "idle" } }, "ses_main"), true)
  for (const statuses of [undefined, null, [], { ses_main: undefined }, { ses_main: { type: "busy" } }, { ses_main: { type: "retry" } }])
    assert.equal(idleSessionStatus(statuses, "ses_main"), false)
})
