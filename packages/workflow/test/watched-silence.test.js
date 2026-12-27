import { mock, test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, open, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { runtimeBytes } from "./test-runtime.js"
import { providerTimeouts, takeRequestTimeout } from "../src/engine/index.js"
import { generationFetch } from "../src/generation-runtime.js"
import { connectFetch, releaseLeases } from "../src/nurel-leases.js"
import { providerBounds } from "../src/reply-bounds.js"
import { openExtend } from "../src/reply-lifetime.js"
import { thinkingView } from "./fixtures/nurel-gateway.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"
import { RUNTIME_PROVIDER_FETCH, StreamReadError, runtimeFetch } from "./fixtures/runtime-provider-fetch.js"


const PINNED = runtimeBytes()
test("the runtime's bounds on a provider's fetch these tests run under are the pinned runtime's own code, byte for byte", { skip: !PINNED && "the pinned runtime is not installed (./setup.sh)" }, async () => {
  assert.ok(RUNTIME_PROVIDER_FETCH, `no pinned runtime windows for ${process.platform}-${process.arch}`)
  const binary = await open(PINNED)
  try {
    for (const window of RUNTIME_PROVIDER_FETCH) {
      const bytes = Buffer.alloc(window.source.length)
      await binary.read(bytes, 0, bytes.length, window.offset)
      assert.equal(bytes.toString("latin1"), window.source, window.name)
    }
  } finally { await binary.close() }
})

const data = (delta, finish = null) => `data: ${JSON.stringify({ id: "attempt-control", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
const effort = { levels: ["low", "medium", "high"], default: "high", transport: "openai", prefixChanges: false }
const CONTRACT = "v=2; mode=extend; scope=answer; budget=65536; folds=2; wall=600; answer=4096"
const tools = [{ type: "function", function: { name: "read", parameters: { type: "object", properties: { filePath: { type: "string" } }, required: ["filePath"] } } }]

// Lets every reader in the chain take what a timer just gave it.
const settle = async () => {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve))
}

async function launched(t, policy) {
  const gateway = await nurelGateway()
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-watched-silence-"))
  t.after(async () => {
    await releaseLeases()
    await gateway.close()
    await rm(directory, { recursive: true, force: true })
  })
  const provider = { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_TEST_KEY", timeoutMs: 20000,
    models: { main: { id: "@main", context: 32768, tools: true, gateway: { thinking: thinkingView({ default_mode: "guard" }) } } } }
  const registry = path.join(directory, "workflow.json")
  await writeFile(registry, JSON.stringify({ providers: { gw: provider } }))
  const bounds = providerBounds(provider)
  assert.equal(bounds.between, 180000, "the runtime's wait between chunks is the contract's 180 s floor")
  const options = providerTimeouts(bounds.bound, bounds.whole, bounds.between)
  const whole = takeRequestTimeout(options)
  const records = []
  const guards = []
  const connection = connectFetch(fetch, { registry, provider: "gw", whole })
  const send = runtimeFetch(generationFetch(connection, { "gw/main": policy }, { roles: { nurel: "coordinator" },
    onTiming: (record) => records.push(record), onGuard: (entry) => guards.push(entry) }), options)
  t.after(() => connection.release())
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() })
  t.after(() => mock.timers.reset())
  // The first attempt: an extend reply's headers and one frame opening a tool call in its reasoning,
  // then nothing unless the test writes more (first.response); when its connection closed.
  const first = {}
  gateway.reply((_entry, response) => {
    response.writeHead(200, { ...answered("extend", gateway), "x-nurel-thinking-contract": CONTRACT })
    response.write(data({ reasoning_content: "STOPPED-ATTEMPT-MARKER <tool_call>" }))
    Object.assign(first, { response, started: Date.now() })
    response.once("close", () => { first.closed = Date.now() })
  })
  const request = (session) => send(`${gateway.url}/v1/chat/completions`, { method: "POST",
    headers: { authorization: `Bearer ${gateway.key}`, "content-type": "application/json", "x-nurel-generation": "gw/main", "x-nurel-agent": "nurel", "x-session-affinity": session },
    body: JSON.stringify({ model: "@main", stream: true, max_tokens: 4096, reasoning_effort: "high", tools, messages: [{ role: "user", content: "Read fixture.txt exactly once if a valid tool call is available, then answer." }] }) })
  return { gateway, records, guards, first, request }
}

const answered = (mode, gateway) => ({ "content-type": "text/event-stream", "x-nurel-dispatched": "true", "x-nurel-model": "qwen3.6", "x-nurel-role": "main",
  "x-nurel-rev": String(gateway.state.rev), "x-nurel-thinking": mode })

// The runtime's SDK reading the reply to its end: every chunk it got, and how its reading ended.
function consume(response) {
  const reader = response.body.getReader()
  const seen = { chunks: [], ended: undefined }
  seen.done = (async () => {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) return
      seen.chunks.push(new TextDecoder().decode(chunk.value))
    }
  })().then(() => { seen.ended = "done" }, (error) => { seen.ended = error })
  return seen
}

// Mocked time moves on in steps, each read in the chain taking what came before the next step, as
// real time gives every reader its turn between timers.
async function pass(ms) {
  for (let step = 0; step < ms; step += 5000) {
    mock.timers.tick(Math.min(5000, ms - step))
    await settle()
  }
}

// held: reasoning the gateway sends inside the opened tool call every 10 s before it goes silent, which
// the tool-call recovery in front of the runtime holds back: the runtime's own wait then counts from
// before the gateway's last byte, and on its own would end the reply a minute before the watchdog's.
for (const scenario of [{ name: "after its first frame", held: 0 }, { name: "after reasoning a reader in front of the runtime holds back", held: 6 }])
  test(`a watched extend reply silent past 180 s ${scenario.name} is the watchdog's: its advised retry reaches the gateway at the lower effort and goes on in the same stream, and the runtime never sees an error to send the original again`, { timeout: 20000 }, async (t) => {
    const { gateway, records, guards, first, request } = await launched(t, { context: 32768, watch: { coordinator: 4096 }, repetitionGuard: false, toolMarkup: true, effort })
    gateway.reply((_entry, response) => {
      response.writeHead(200, answered("guard", gateway))
      response.end(`${data({ content: "COMPLETED-RETRY-ANSWER" })}${data({}, "stop")}data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\ndata: [DONE]\n\n`)
    })
    const seen = consume(await request(`ses_watched_${scenario.held}`))
    await settle()
    for (let part = 0; part < scenario.held; part++) {
      await pass(10000)
      first.response.write(data({ reasoning_content: `{"name": "read", "arguments": {"filePath": "part-${part}.txt"` }))
      // The reply's lifetime took the bytes in: its last byte is now.
      while (openExtend(`ses_watched_${scenario.held}`).byteAt !== Date.now()) await new Promise((resolve) => setImmediate(resolve))
    }
    const quiet = Date.now()
    await pass(175000)
    assert.equal(seen.ended, undefined, `short of the silence bound, the reply still streams (${seen.ended})`)
    assert.equal(gateway.chats().length, 1)
    await pass(5000)
    await seen.done
    assert.equal(seen.ended, "done", `the runtime's reading ended ${seen.ended instanceof Error ? `with ${seen.ended.name}: ${seen.ended.message}` : "without its answer"}`)
    const chats = gateway.chats()
    assert.equal(chats.length, 2, "the stopped attempt and the advised retry, and no other request")
    assert.equal(chats[0].body.reasoning_effort, "high")
    assert.equal(chats[1].body.reasoning_effort, "medium", "the retry asks one effort level lower")
    assert.match(chats[1].body.messages.at(-1).content, /\[NurelCode\] Your previous attempt at this reply thought for about \d+ tokens without acting, so NurelCode stopped it\./)
    assert.doesNotMatch(JSON.stringify(chats[0].body.messages), /\[NurelCode\] Your previous attempt/)
    assert.ok(first.closed - quiet >= 180000 && first.closed - quiet < 181000, `the stopped attempt's connection closed at 180 s of silence (${first.closed - quiet} ms)`)
    const text = seen.chunks.join("")
    const stopped = seen.chunks.findIndex((chunk) => chunk.includes("asked again"))
    assert.equal(seen.chunks.slice(0, stopped).join("").includes("part-"), false, "the held reasoning reached the runtime only once the attempt was stopped")
    assert.match(text, /then nothing from the gateway for 180 s, without an action; asked again at effort medium\.\]/)
    assert.match(text, /COMPLETED-RETRY-ANSWER/)
    assert.ok(text.endsWith("data: [DONE]\n\n"))
    assert.deepEqual(guards.map((entry) => [entry.outcome, entry.reason, entry.effort?.to]), [["reissued", "silence", "medium"]])
    assert.deepEqual(records.map((record) => [record.watchdog, record.finish]), [["reissued", "stop"]], "the completed retry owns the one timing record")
  })

test("an unwatched extend reply silent past 180 s keeps the runtime's own wait between chunks: it ends at 180 s as the read timeout the runtime sends again", { timeout: 20000 }, async (t) => {
  const { gateway, first, request } = await launched(t, { context: 32768, repetitionGuard: false, toolMarkup: true, effort })
  const seen = consume(await request("ses_unwatched_silence"))
  await settle()
  await pass(175000)
  assert.equal(seen.ended, undefined, "short of the runtime's wait, the reply still streams")
  await pass(5000)
  await seen.done
  assert.ok(seen.ended instanceof StreamReadError, `the runtime's own read timeout ended it (${seen.ended})`)
  assert.equal(seen.ended.message, "SSE read timed out")
  assert.equal(gateway.chats().length, 1, "nothing NurelCode sent again")
  assert.deepEqual(seen.chunks.filter((chunk) => chunk.startsWith(":")), [], "nothing but the gateway's own bytes")
  await settle()
  assert.ok(first.closed - first.started >= 180000 && first.closed - first.started < 181000, `its connection closed at the runtime's 180 s wait (${first.closed - first.started} ms)`)
})
