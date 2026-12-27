// Runs in the runtime's own Bun (BUN_BE_BUN=1): reads one event stream from URL paced, one direct,
// one through the provider fetch wrapper NurelCode puts first, a short one with a long pace, and
// cancels the last after its first chunk. Prints what each read returned.
import { connectFetch } from "../../src/nurel-leases.js"
import { replyStream } from "../../src/reply-stream.js"

const url = process.argv[2]
const decoder = new TextDecoder()
const readAll = async (response) => {
  const reader = response.body.getReader()
  const chunks = []
  for (;;) {
    const next = await reader.read()
    if (next.done) return chunks
    chunks.push(decoder.decode(next.value))
  }
}
const paced = await readAll(replyStream(await fetch(url), { pace: 50 }))
const direct = await readAll(await fetch(url))
const connected = await readAll(await connectFetch(fetch, { provider: "lan" })(url))
const json = []
for (const status of [400, 503]) for (const route of ["direct", "connected"]) {
  const response = route === "direct"
    ? replyStream(await fetch(`${url}json/${status}`), { pace: 50, observers: [() => undefined] })
    : await connectFetch(fetch, { provider: "lan" })(`${url}json/${status}`)
  json.push({ route, status: response.status, cloned: await response.clone().json(), body: await response.json() })
}
// A long pace: the read that ends the stream after its [DONE] must not wait for it.
const started = performance.now()
const finished = await readAll(replyStream(await fetch(`${url}short`), { pace: 1000 }))
const finishMs = performance.now() - started
const cancelled = replyStream(await fetch(`${url}cancel`), { pace: 50 }).body.getReader()
const first = await cancelled.read()
await cancelled.cancel()
console.log(JSON.stringify({ bun: process.versions.bun, paced, direct, connected, json, finished, finishMs, first: decoder.decode(first.value) }))
