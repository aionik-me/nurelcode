import assert from "node:assert/strict"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { RUNTIME } from "../../src/engine/index.js"

// The broker currently receives the plugin's v1 client. Exercise that pinned SDK over HTTP,
// without starting the runtime or replacing any client method with a test implementation.
export async function settlementServer(t) {
  const bases = [import.meta.url, new URL("../../../../.nurel/runtime/package.json", import.meta.url).href, process.env.NURELCODE_TEST_OPENCODE].filter(Boolean)
  const candidates = [...new Set(bases.flatMap((base) => createRequire(base).resolve.paths(RUNTIME.sdkPackage) ?? []))]
  const packages = await Promise.all(candidates.map(async (folder) => {
    const file = path.join(folder, RUNTIME.sdkPackage, "package.json")
    const manifest = await readFile(file, "utf8").then(JSON.parse).catch(() => undefined)
    return manifest?.version === RUNTIME.version ? { folder: path.dirname(file), entry: manifest.exports["./client"].import } : undefined
  }))
  const installed = packages.find(Boolean)
  assert.ok(installed, "the pinned runtime's pure SDK is required for the settlement contracts")
  const { createOpencodeClient } = await import(pathToFileURL(path.join(installed.folder, installed.entry)).href)
  const state = { requests: [], statuses: {}, messages: [], beforeStatus: undefined, beforeMessages: undefined, statusCode: 200 }
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1")
    state.requests.push({ method: request.method, route: url.pathname, directory: url.searchParams.get("directory") })
    if (request.method !== "GET") return response.writeHead(405).end()
    if (url.pathname === "/session/status") {
      await state.beforeStatus?.()
      return response.writeHead(state.statusCode, { "content-type": "application/json" }).end(JSON.stringify(state.statuses))
    }
    if (/^\/session\/[^/]+\/message$/.test(url.pathname)) {
      await state.beforeMessages?.()
      const limit = url.searchParams.get("limit")
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(limit ? state.messages.slice(-Number(limit)) : state.messages))
    }
    response.writeHead(404).end()
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { state, client: createOpencodeClient({ baseUrl: `http://127.0.0.1:${server.address().port}` }) }
}
