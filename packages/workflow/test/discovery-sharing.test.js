import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import { imageCapabilities } from "../src/plugins/connect.js"
import { readMedia } from "../src/nurel-connect.js"

test("parallel discovery shares one read per gateway, key and route and rechecks later", async (t) => {
  const requests = []
  let unchanged = 0
  let denied = false
  const server = createServer((req, res) => {
    requests.push(req.url)
    if (denied) return res.writeHead(403).end()
    const role = req.url.split("/")[2].slice(0, -1)
    const model = req.headers.authorization.split(" ")[1]
    const etag = `"${model}-${role}"`
    if (req.headers["if-none-match"] === etag) {
      unchanged++
      return res.writeHead(304, { etag }).end()
    }
    res.writeHead(200, { etag, "cache-control": "private, no-cache", "content-type": "application/json" })
    res.end(JSON.stringify({ data: [{ model, role: "@" + role }] }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const provider = { kind: "nurel", baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: "DISCOVERY" }
  const env = { DISCOVERY: "one" }
  const read = () => Promise.all([imageCapabilities(provider, { env }), readMedia(provider, env), readMedia(provider, env, fetch, { route: "meshes" })])
  const batch = await Promise.all([...Array.from({ length: 16 }, read), imageCapabilities(provider, { env: { DISCOVERY: "two" } })])
  assert.equal(requests.length, 4)
  assert.equal(batch[0][0].model, "one")
  assert.equal(batch[0][1].maxAgeMs, 0)
  assert.equal(batch[16].model, "two")
  assert.equal((await imageCapabilities(provider, { env })).model, "one")
  assert.equal(requests.length, 5)
  assert.equal(unchanged, 1)
  denied = true
  assert.equal(await imageCapabilities(provider, { env }), undefined)
  assert.equal(await imageCapabilities(provider, { env, cached: true }), undefined)
  assert.equal(requests.length, 6)
})

test("no-store discovery reaches the caller without retaining private offers", async () => {
  const { cachedConnect, readConnect, refreshMedia, refreshMesh } = await import("../src/nurel-connect.js")
  const provider = { kind: "nurel", baseURL: "http://no-store.test/v1", apiKeyEnv: "DISCOVERY" }
  const env = { DISCOVERY: "private" }
  await readConnect(provider, env, async () => Response.json({ schema: "nurel.connect/v1", rev: 1, models: [], roles: {} }))
  const transport = async () => Response.json({ data: ["image", "video", "mesh"].map((name) => ({ model: name, role: "@" + name })) },
    { headers: { "cache-control": "private, no-store" } })
  assert.equal((await imageCapabilities(provider, { env, transport })).model, "image")
  assert.equal((await refreshMedia(provider, env, transport)).video.model, "video")
  assert.equal((await refreshMesh(provider, env, transport)).entry.model, "mesh")
  assert.equal(await imageCapabilities(provider, { env, cached: true }), undefined)
  assert.equal(cachedConnect(provider, env).media, undefined)
  assert.equal(cachedConnect(provider, env).mesh.entry, undefined)
})
