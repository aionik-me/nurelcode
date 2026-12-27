import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import { test } from "node:test"
import { eraseConnectProject } from "../src/nurel-connect.js"

// Only a disposable loopback gateway. The router team can replay these responses
// from its own fixtures without exporting credentials or client history.
const project = "2eb6aaae-d27a-4955-a8e6-134a58d62c3c"
const plan = { schema: "nurel.project-history/v1", project, can_delete: true }
const pending = { ...plan, status: "pending", complete: false, remaining: 1 }
const deleted = { ...plan, status: "deleted", complete: true, remaining: 0, receipt: "erasure-1",
  verified: true, stores: { exchanges: 0, caches: 0, logs: 0 } }

test("Connect erasure rejects uncertain results and retries under the same project key", async (t) => {
  const requests = []
  const replies = []
  const server = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization, req.headers["x-nurel-project"], req.headers["idempotency-key"]])
    const [status, body] = replies.shift() ?? [500, {}]
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(body))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const provider = { kind: "nurel", baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: "TEST_KEY" }
  const erase = () => eraseConnectProject(provider, project, { TEST_KEY: "test-only" })
  const check = (...methods) => {
    assert.deepEqual(requests.splice(0), methods.map((method) => [
      method, `/nurel/v1/projects/${project}/history`, "Bearer test-only", project, project,
    ]))
    assert.equal(replies.length, 0)
  }

  for (const denied of [[403, {}], [404, {}], [200, { ...plan, can_delete: false }],
    [200, { ...plan, project: "other" }], [200, { ...plan, schema: "unknown" }]]) {
    replies.push(denied)
    await assert.rejects(erase())
    check("GET")
  }

  const blocked = { ...pending, verification_blocker: "legacy_inference" }
  replies.push([200, blocked])
  await assert.rejects(erase(), { code: "NUREL_ERASURE_LEGACY" })
  check("GET")
  replies.push([200, plan], [202, blocked])
  await assert.rejects(erase(), { code: "NUREL_ERASURE_LEGACY" })
  check("GET", "DELETE")

  replies.push([200, plan], [202, pending], [200, blocked])
  await assert.rejects(erase(), { code: "NUREL_ERASURE_LEGACY" })
  check("GET", "DELETE", "GET")

  // A contradictory receipt must never authorize local erasure. A newer
  // gateway may also report a blocker that this client has not seen before.
  for (const blocker of ["legacy_inference", "unknown_worker"]) {
    const conflict = { ...deleted, verification_blocker: blocker }
    replies.push([200, plan], [200, deleted], [200, conflict])
    await assert.rejects(erase(), /cannot verify/i)
    check("GET", "DELETE", "GET")
  }

  replies.push([200, plan], [202, { ...pending, project: "other" }])
  await assert.rejects(erase(), /incomplete/)
  check("GET", "DELETE")

  // A draining worker advances only on DELETE. Reuse the project key
  // and read the final outcome independently even after multiple retries.
  replies.push([200, plan], [202, pending], [200, pending], [202, pending], [200, pending], [200, deleted], [200, deleted])
  assert.equal(await erase(), deleted.receipt)
  check("GET", "DELETE", "GET", "DELETE", "GET", "DELETE", "GET")

  replies.push([200, plan], [202, pending], [200, { ...pending, can_delete: false }])
  await assert.rejects(erase(), /incomplete/)
  check("GET", "DELETE", "GET")

  replies.push([200, plan], [202, pending], [200, deleted], [200, deleted], [200, deleted])
  assert.equal(await erase(), deleted.receipt)
  check("GET", "DELETE", "GET", "DELETE", "GET")

  replies.push([200, plan], [202, pending], [200, deleted], [202, pending])
  await assert.rejects(erase(), { code: "NUREL_ERASURE_PENDING" })
  check("GET", "DELETE", "GET", "DELETE")

  replies.push([200, plan], [202, pending], [200, { ...deleted, receipt: "another" }], [200, deleted], [200, deleted])
  await assert.rejects(erase(), /incomplete/)
  check("GET", "DELETE", "GET", "DELETE", "GET")

  replies.push([200, pending], [200, deleted], [503, {}])
  await assert.rejects(erase())
  check("GET", "DELETE", "GET")

  for (const change of [{ project: "other" }, { receipt: "different" }, { status: "pending" },
    { complete: false }, { remaining: 1 }, { schema: "unknown" }, { verified: false },
    { stores: { ...deleted.stores, replicas: 1 } }, { stores: undefined }]) {
    replies.push([200, plan], [200, deleted], [200, { ...deleted, ...change }])
    await assert.rejects(erase(), /incomplete/)
    check("GET", "DELETE", "GET")
  }

  replies.push([200, { ...deleted, receipt: "earlier" }], [200, deleted], [200, deleted])
  await assert.rejects(erase(), /incomplete/)
  check("GET", "DELETE", "GET")

  replies.push([200, deleted], [200, deleted], [200, deleted])
  assert.equal(await erase(), deleted.receipt)
  check("GET", "DELETE", "GET")
})
