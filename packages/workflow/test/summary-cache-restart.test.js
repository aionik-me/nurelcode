import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { generationFetch } from "../src/generation-runtime.js"
import { summaryPrefixStore } from "../src/summary-prefix-store.js"
import { buildConfig } from "../src/config.js"
import { saveRegistry } from "../src/registry.js"
import { privateEnvironment } from "../src/privacy.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { CAPABILITIES, transcript } from "../src/engine/index.js"
import { removeLast } from "./fixtures/remove-last.js"

// The prefix a summary's cache-reuse form continues: the session's last normal request's system prompt and
// carried fields, kept across restarts (src/summary-prefix-store.js). The cache-reuse form itself, from a
// proven conversation, is tested in summary-frames.test.js and with the installed runtime below.
test("a restarted session keeps the last tool-free normal request's prefix rather than earlier tools", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-summary-tool-free-"))
  removeLast(t, workspace)
  const transport = async () => new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Complete." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  const store = summaryPrefixStore(workspace)
  const fetcher = generationFetch(transport, { "lan/glm": { context: 524288, repetitionGuard: false } }, { prefixStore: store })
  const headers = { "x-nurel-generation": "lan/glm", "x-session-affinity": "ses_tool_free", "x-nurel-agent": "nurel" }
  const url = "http://fixture.invalid/v1/chat/completions"
  const body = { model: "fixture", stream: false, id_slot: 0, messages: [{ role: "system", content: "Earlier system." }, { role: "user", content: "Review" }], tools: [{ type: "function", function: { name: "read", parameters: {} } }] }
  await fetcher(url, { headers, body: JSON.stringify(body) })
  const toolFree = { ...body, messages: [{ role: "system", content: "Final write-up system." }, ...body.messages.slice(1)], tool_choice: "none" }
  delete toolFree.tools
  await fetcher(url, { headers, body: JSON.stringify(toolFree) })
  const saved = await store.load(JSON.stringify([url, "fixture", 0, "ses_tool_free"]))
  assert.deepEqual(saved.system, toolFree.messages.slice(0, 1))
  assert.deepEqual(saved.fields, { tool_choice: "none" })
})

for (const agent of ["title", "summary"]) test(`native ${agent} generation cannot replace a conversation's persisted summary prefix`, async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-summary-helper-"))
  removeLast(t, workspace)
  const transport = async () => new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Complete." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  const store = summaryPrefixStore(workspace)
  const fetcher = generationFetch(transport, { "lan/glm": { context: 524288, repetitionGuard: false } }, { prefixStore: store })
  const headers = { "x-nurel-generation": "lan/glm", "x-session-affinity": "ses_helper_prefix" }
  const url = "http://fixture.invalid/v1/chat/completions"
  const normal = { model: "fixture", stream: false, messages: [{ role: "system", content: "Stable conversation policy." }, { role: "user", content: "Verified project question." }],
    tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }], tool_choice: "auto" }
  await fetcher(url, { headers: { ...headers, "x-nurel-agent": "nurel" }, body: JSON.stringify(normal) })
  await fetcher(url, { headers: { ...headers, "x-nurel-agent": agent }, body: JSON.stringify({ ...normal,
    messages: [{ role: "system", content: "Internal display metadata policy." }, { role: "user", content: "Describe this conversation briefly." }], tools: [], tool_choice: "none" }) })
  assert.equal((await readdir(path.join(workspace, ".nurel/summary-prefixes"))).length, 1, "display metadata does not spend conversation prefix storage")
  const saved = await store.load(JSON.stringify([url, "fixture", undefined, "ses_helper_prefix"]))
  assert.deepEqual(saved.system, normal.messages.slice(0, 1))
  assert.deepEqual(saved.fields, { tools: normal.tools, tool_choice: "auto" })
})

const executable = process.env.NURELCODE_TEST_OPENCODE
test("installed runtime manual compaction after a process restart restores the normal system and tools", { skip: !executable, timeout: 60000 }, (t) =>
  withRuntimeFixture({ name: t.name, timeout: 60000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["config", "data", "state", "cache", "home", "project/.opencode"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    registry.specialists = {}
    registry.compaction = { auto: false, prune: false }
    Object.assign(registry.providers.lan.models.glm, { id: "fixture-summary-restart", context: 524288, contextMode: "manual",
      generation: { reasoningRetention: "all", repetitionGuard: false } })
    const filename = path.join(directory, "registry.json")
    await saveRegistry(filename, registry)
    const trace = path.join(directory, "requests.jsonl")
    const environment = (compact) => {
      const config = buildConfig(registry, filename, project)
      config.agent.title = { disable: true }
      config.agent.summary = { disable: true }
      config.plugin.unshift([new URL("./fixtures/summary-cache-provider.js", import.meta.url).href, { trace, compact }])
      return { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
        XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
        OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }
    }
    const first = await run(executable, ["run", "--format", "json", "--agent", "nurel", "Review the project."], { cwd: project, env: environment(false) }, { name: "normal", timeout: 20000 })
    const sessionID = first.stdout.trim().split("\n").map(JSON.parse).find((event) => event.sessionID)?.sessionID
    assert.ok(sessionID)
    await run(executable, ["run", "--format", "json", "--agent", "nurel", "--session", sessionID, "Compact this session."], { cwd: project, env: environment(true) }, { name: "manual-compaction", timeout: 20000 })
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(requests.length, 2, "manual compaction sends one summary without synthetic continuation")
    const [normal, summary] = requests
    assert.ok(normal.tools.length > 0)
    assert.deepEqual((await readFile(`${trace}.agents`, "utf8")).trim().split("\n").map(JSON.parse), ["nurel", transcript.summaryAgent], "the second actual native generation must be compaction")
    const system = (body) => body.messages.filter((message) => message.role === "system")
    assert.ok(JSON.stringify(system(summary)) === JSON.stringify(system(normal)), "the actual restarted summary request preserves all original system bytes")
    assert.deepEqual(summary.tools, normal.tools)
    assert.equal(JSON.stringify(summary.messages.slice(0, normal.messages.length)), JSON.stringify(normal.messages), "native compaction preserves every earlier rendered message byte")
    const appended = summary.messages.slice(normal.messages.length)
    // The last HTTP request excludes the assistant reply it subsequently
    // generated. That reply is also in the server cache before compaction.
    assert.equal(appended.length, CAPABILITIES.compactionInput === "serialized" ? 2 : 3)
    assert.equal(appended[0].role, "assistant")
    assert.equal(appended[0].content, "Review in progress; ready for compaction.")
    if (CAPABILITIES.compactionInput === "structured") {
      assert.equal(appended[1].role, "user")
      assert.equal(appended[1].content, "What did we do so far?", "native structured compaction includes its user marker")
    }
    assert.equal(appended.at(-1).role, "user")
    assert.equal(transcript.summaryRequest({ messages: [appended.at(-1)] }), true)
    for (const key of ["tool_choice", "parallel_tool_calls", "chat_template_kwargs", "reasoning_effort"]) assert.deepEqual(summary[key], normal[key], key)
  }))
