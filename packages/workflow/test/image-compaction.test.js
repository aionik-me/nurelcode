import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { generationFetch } from "../src/generation-runtime.js"
import { summaryPrefixStore } from "../src/summary-prefix-store.js"
import { removeLast } from "./fixtures/remove-last.js"

const url = "http://image-summary-fixture.invalid/v1/chat/completions"
const normal = () => ({ model: "visual-fixture", stream: true, messages: [{ role: "system", content: "Stable visual coordinator policy." },
  { role: "user", content: [{ type: "text", text: "Inspect this screenshot." }, { type: "image_url", image_url: { url: "data:image/png;base64," + "A".repeat(2_000_000) } }] }],
  tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }] })
const headers = { "x-nurel-generation": "lan/visual", "x-nurel-agent": "nurel", "x-session-affinity": "ses_image_budget" }
const options = (workspace) => ({ prefixStore: summaryPrefixStore(workspace), onTiming() {} })
const stream = (counts = { timings: { prompt_n: 1000, cache_n: 399000 } }) => new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Visible complete response." }, finish_reason: "stop" }], ...counts })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
const summary = (body) => ({ ...body, messages: [{ role: "system", content: "Native summarizer policy." }, ...body.messages.slice(1), { role: "assistant", content: "The screenshot has been checked." }, { role: "user", content: "Provide a detailed prompt for continuing our conversation." }], tools: undefined })

test("standard input usage calibrates a text-only summary after restart without engine timings", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-text-summary-usage-"))
  removeLast(t, workspace)
  const sent = []
  const transport = async (_url, init) => { sent.push(JSON.parse(init.body)); return stream({ usage: { prompt_tokens: 45000 } }) }
  const policies = { "lan/visual": { context: 65536, repetitionGuard: false } }
  const body = { model: "text-fixture", stream: true, messages: [{ role: "system", content: "Stable text policy" }, { role: "user", content: "text ".repeat(36000) }] }
  await (await generationFetch(transport, policies, options(workspace))(url, { headers, body: JSON.stringify(body) })).text()
  const compact = summary(body)
  const response = await generationFetch(transport, policies, options(workspace))(url, { headers: { ...headers, "x-nurel-agent": "compaction" }, body: JSON.stringify(compact) })
  assert.equal(response.status, 200, "Measured server input fits; the fixed 3-char fallback would reject it")
  await response.text()
  assert.equal(sent.length, 2)
  assert.deepEqual(sent[1].messages, compact.messages, "it goes as it is")
})

test("cached-only standard usage cannot clamp an implausible text ratio into an unsafe summary", async () => {
  const saved = []
  let calls = 0
  const fetcher = generationFetch(async () => { calls++; return stream({ usage: { prompt_tokens: 100 } }) },
    { "lan/visual": { context: 8192, repetitionGuard: false } }, { onTiming() {}, prefixStore: {
      async load() {}, async save(_key, entry) { if (entry) saved.push(structuredClone(entry)) },
    } })
  const body = { model: "cached-only", stream: true, messages: [{ role: "system", content: "Policy" }, { role: "user", content: "word ".repeat(5000) }] }
  await (await fetcher(url, { headers, body: JSON.stringify(body) })).text()
  assert.equal(saved.at(-1).charsPerToken, undefined)
  assert.equal((await fetcher(url, { headers: { ...headers, "x-nurel-agent": "compaction" }, body: JSON.stringify(summary(body)) })).status, 400)
  assert.equal(calls, 1, "The invalid ratio cannot authorize an oversized summary")
})

test("out-of-band standard usage retains an earlier valid calibration", async () => {
  const saved = []
  let tokens = 7000
  const fetcher = generationFetch(async () => stream({ usage: { prompt_tokens: tokens } }), { "lan/visual": { repetitionGuard: false } }, { onTiming() {}, prefixStore: {
    async load() {}, async save(_key, entry) { if (entry) saved.push(structuredClone(entry)) },
  } })
  const body = { model: "ratio-control", stream: true, messages: [{ role: "system", content: "Policy" }, { role: "user", content: "word ".repeat(5000) }] }
  await (await fetcher(url, { headers, body: JSON.stringify(body) })).text()
  const valid = saved.at(-1).charsPerToken
  assert.ok(valid > 3 && valid < 4)
  for (const invalid of [100, 50000]) {
    tokens = invalid
    await (await fetcher(url, { headers, body: JSON.stringify(body) })).text()
    assert.equal(saved.at(-1).charsPerToken, valid)
  }
})

for (const restart of [false, true]) for (const counts of [{ timings: { prompt_n: 1000, cache_n: 399000 } }, { usage: { prompt_tokens: 400000 } }]) {
  test(`an image summary fits by the measured image tokens and goes with its image, using ${counts.timings ? "llama.cpp timings" : "standard usage"} (${restart ? "after restart" : "in process"})`, async (t) => {
    const workspace = await mkdtemp(path.join(tmpdir(), "nurel-image-summary-"))
    removeLast(t, workspace)
    const sent = []
    const transport = async (_url, init) => { sent.push(JSON.parse(init.body)); return stream(counts) }
    const start = () => generationFetch(transport, { "lan/visual": { context: 524288, repetitionGuard: false } }, options(workspace))
    const first = start()
    const body = normal()
    await (await first(url, { headers, body: JSON.stringify(body) })).text()
    const files = await readdir(path.join(workspace, ".nurel/summary-prefixes"))
    const filename = path.join(workspace, ".nurel/summary-prefixes", files[0])
    let saved
    for (let attempt = 0; attempt < 100; attempt++) {
      saved = JSON.parse(await readFile(filename, "utf8"))
      if (saved.entry.imageBudget) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(saved.entry.imageBudget?.tokens, 400000)
    assert.ok(saved.entry.imageBudget.textChars < 1000)
    assert.ok(saved.entry.imageBudget.images.match(/^[a-f0-9]{64}$/))
    assert.ok((await readFile(filename, "utf8")).length < 2000, "No image bytes or conversation can be persisted in the measurement")
    const compact = summary(body)
    const response = await (restart ? start() : first)(url, { headers: { ...headers, "x-nurel-agent": "compaction" }, body: JSON.stringify(compact) })
    assert.equal(response.status, 200)
    await response.text()
    assert.equal(sent.length, 2)
    assert.deepEqual(sent[1].messages, compact.messages)
    assert.equal(body.messages[1].content[1].image_url.url.length, 2_000_022)
  })
}

test("changed images and incomplete input counts cannot reuse a visual measurement: the summary goes without the unmeasured image", async () => {
  const omitted = { type: "text", text: "[image omitted to fit the summary request]" }
  for (const counts of [{}, { timings: { cache_n: 1000 } }, { usage: { prompt_tokens: "1000" } }]) {
    const sent = []
    const fetcher = generationFetch(async (_url, init) => { sent.push(JSON.parse(init.body)); return stream(counts) }, { "lan/visual": { context: 524288, repetitionGuard: false } }, { onTiming() {} })
    const body = normal()
    await (await fetcher(url, { headers, body: JSON.stringify(body) })).text()
    const response = await fetcher(url, { headers: { ...headers, "x-nurel-agent": "compaction" }, body: JSON.stringify(summary(body)) })
    assert.equal(response.status, 200)
    await response.text()
    assert.equal(sent.length, 2)
    assert.deepEqual(sent[1].messages[1].content, [body.messages[1].content[0], omitted])
  }
  const sent = []
  const fetcher = generationFetch(async (_url, init) => { sent.push(JSON.parse(init.body)); return stream() }, { "lan/visual": { context: 524288, repetitionGuard: false } }, { onTiming() {} })
  const body = normal()
  await (await fetcher(url, { headers, body: JSON.stringify(body) })).text()
  const changed = summary(body)
  changed.messages[1].content[1].image_url.detail = "high"
  const response = await fetcher(url, { headers: { ...headers, "x-nurel-agent": "compaction" }, body: JSON.stringify(changed) })
  assert.equal(response.status, 200)
  await response.text()
  assert.deepEqual(sent[1].messages[1].content, [body.messages[1].content[0], omitted], "a changed image is not the measured one")
})

test("rejected summary cannot erase the completed normal image measurement needed to retry", async () => {
  let calls = 0
  const fetcher = generationFetch(async () => {
    calls++
    if (calls === 2 || calls === 3) return new Response(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "No visible summary" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
    return stream()
  }, { "lan/visual": { context: 524288, repetitionGuard: false } }, { onTiming() {} })
  const body = normal()
  await (await fetcher(url, { headers, body: JSON.stringify(body) })).text()
  const compact = { headers: { ...headers, "x-nurel-agent": "compaction" }, body: JSON.stringify(summary(body)) }
  await assert.rejects((await fetcher(url, compact)).text(), /no visible summary text/)
  const retried = await fetcher(url, compact)
  assert.equal(retried.status, 200)
  await retried.text()
  assert.equal(calls, 4)
})

test("a failed resumed normal turn keeps the persisted completed image measurement", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-image-resumed-failure-"))
  removeLast(t, workspace)
  const policies = { "lan/visual": { context: 524288, repetitionGuard: false } }
  const body = normal()
  const first = generationFetch(async () => stream(), policies, options(workspace))
  await (await first(url, { headers, body: JSON.stringify(body) })).text()
  // The next request awaits the actual pending prefix write; then the old
  // process can be discarded without racing its diagnostic persistence.
  const files = await readdir(path.join(workspace, ".nurel/summary-prefixes"))
  const filename = path.join(workspace, ".nurel/summary-prefixes", files[0])
  for (let attempt = 0; attempt < 100 && !JSON.parse(await readFile(filename, "utf8")).entry.imageBudget; attempt++)
    await new Promise((resolve) => setTimeout(resolve, 10))
  let calls = 0
  const resumed = generationFetch(async () => ++calls === 1 ? new Response("Context full", { status: 400 }) : stream(), policies, options(workspace))
  assert.equal((await resumed(url, { headers, body: JSON.stringify(body) })).status, 400)
  const response = await resumed(url, { headers: { ...headers, "x-nurel-agent": "compaction" }, body: JSON.stringify(summary(body)) })
  assert.equal(response.status, 200)
  await response.text()
  assert.equal(calls, 2)
})

test("critical image measurement flushes before the terminal bytes reach the SDK", async () => {
  let release
  let saved = false
  let delivered = false
  const fetcher = generationFetch(async () => stream(), { "lan/visual": { context: 524288, repetitionGuard: false } }, {
    onTiming() { throw new Error("Diagnostics are unavailable") }, prefixStore: { async load() {}, async save(_key, entry) {
      if (!entry?.imageBudget) return
      await new Promise((resolve) => { release = resolve })
      saved = true
    } },
  })
  const response = await fetcher(url, { headers, body: JSON.stringify(normal()) })
  const pending = response.text().then((text) => { delivered = true; return text })
  for (let attempt = 0; attempt < 100 && !release; attempt++) await new Promise((resolve) => setTimeout(resolve, 1))
  assert.ok(release)
  assert.equal(delivered, false)
  release()
  assert.match(await pending, /Visible complete response/)
  assert.equal(saved, true)
})

test("a stalled measurement store cannot hold a successful response indefinitely", { timeout: 2000 }, async () => {
  const fetcher = generationFetch(async () => stream(), { "lan/visual": { context: 524288, repetitionGuard: false } }, {
    onTiming() {}, prefixStore: { async load() {}, save(_key, entry) { return entry?.imageBudget ? new Promise(() => {}) : Promise.resolve() } },
  })
  assert.match(await (await fetcher(url, { headers, body: JSON.stringify(normal()) })).text(), /Visible complete response/)
})
