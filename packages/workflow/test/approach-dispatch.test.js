import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const tree = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../..")
const { approachResult, takeApproachNote } = await import(pathToFileURL(path.join(tree, "packages/workflow/src/approach-loop.js")))
const { generationFetch } = await import(pathToFileURL(path.join(tree, "packages/workflow/src/generation-runtime.js")))

for (const mode of ["retired", "aborted"]) test(`an unsent ${mode} request must leave approach advice for the next model request`, async (t) => {
  const bodies = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    bodies.push(JSON.parse(Buffer.concat(chunks).toString()))
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ id: "done", choices: [{ index: 0, message: { role: "assistant", content: "Done." }, finish_reason: "stop" }] }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const session = `ses_dispatch_${mode}`
  t.after(() => takeApproachNote(session))
  for (let n = 0; n < 3; n++) approachResult(session, { tool: "bash", subject: "python3 solve.py", failed: true, exit: 1 })
  const send = generationFetch(fetch, { "fx/model": { context: 262144 } }, { currentFrame: () => false, onTiming: () => {} })
  const url = `http://127.0.0.1:${server.address().port}/v1/chat/completions`
  const body = JSON.stringify({ model: "model", messages: [{ role: "user", content: "Solve it." }] })
  const headers = { "content-type": "application/json", "x-nurel-generation": "fx/model", "x-nurel-agent": "nurel", "x-session-affinity": session }
  if (mode === "retired") assert.equal((await send(url, { method: "POST", headers: { ...headers, "x-nurel-frame": "retired-frame" }, body })).status, 400)
  if (mode === "aborted") await assert.rejects(send(url, { method: "POST", headers, body, signal: AbortSignal.abort(new Error("caller stopped")) }), /caller stopped/)
  assert.equal(bodies.length, 0, "the refused request never reached the model")
  const response = await send(url, { method: "POST", headers, body })
  await response.json()
  assert.equal(bodies.length, 1)
  assert.match(JSON.stringify(bodies[0].messages), /One approach has now failed 3 times/, "the next actual dispatch must carry the note")
})
