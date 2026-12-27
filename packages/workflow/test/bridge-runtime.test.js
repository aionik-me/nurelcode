import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { buildConfig } from "../src/config.js"
import { initBridge, listMessages, readMessage, readState } from "../src/bridge.js"
import { privateEnvironment } from "../src/privacy.js"
import { runtimeEnv } from "../src/engine/index.js"
import { teamStore } from "../src/team-store.js"
import { prepareTui } from "../src/tui-config.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE
const execute = promisify(execFile)

test("installed runtime bridge: an offline peer request survives restart and reaches the visible coordinator and real reply tools", { skip: !executable, timeout: 180000 }, (t) =>
  withRuntimeFixture({ name: t.name, timeout: 175000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "cache", "state", "tmp", "project/.opencode"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    await teamStore(project)
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }), { mode: 0o600 })
    const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
    registry.specialists = {}
    registry.providers = { lan: registry.providers.lan }
    registry.compaction = { auto: false, prune: false }
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    Object.assign(registry.providers.lan.models.glm, { id: "fixture-bridge", context: 524288, contextMode: "manual" })
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    const trace = path.join(directory, "requests.jsonl")
    const events = path.join(directory, "session-events.jsonl")
    const attachments = path.join(directory, "attachments.jsonl")
    const config = buildConfig(registry, filename, project)
    config.agent.title = { disable: true }
    config.agent.summary = { disable: true }
    config.plugin.unshift([new URL("./fixtures/bridge-provider.js", import.meta.url).href, { trace, events, attachments }])
    const tui = await prepareTui(registry, {}, true, filename)
    await writeFile(path.join(directory, "tui.json"), await readFile(tui.tuiConfig))
    await tui.cleanup()
    const env = runtimeEnv({
      ...privateEnvironment(Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OPENCODE_|NUREL_|NURELCODE_)/.test(key)))), ...tui.env,
      HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
      XDG_CACHE_HOME: path.join(directory, "cache"), XDG_STATE_HOME: path.join(directory, "state"), TMPDIR: path.join(directory, "tmp"),
      NUREL_WORKSPACE: project, TERM: "xterm-256color",
    }, { cwd: project, config, tuiConfig: path.join(directory, "tui.json"), projectConfig: false })
    const first = await run(executable, ["run", "--format", "json", "--agent", "nurel", "BRIDGE ORIGINAL."], { cwd: project, env }, { name: "original conversation", timeout: 25000 })
    const session = first.stdout.trim().split("\n").map(JSON.parse).find((event) => event.sessionID)?.sessionID
    assert.ok(session)
    const settings = await initBridge(project, { exchange: path.join(directory, "exchange"), peers: ["claude"] })
    await run(executable, ["run", "--format", "json", "--agent", "nurel", "--session", session, "BRIDGE ENABLED."], { cwd: project, env }, { name: "enable bridge on original session", timeout: 25000 })
    const cutover = JSON.parse(await readFile(path.join(project, ".nurel", "bridge-state.json"), "utf8"))
    assert.equal(cutover.delivered, 0, "the actual plugin persists its cutover before main exits")
    const posting = execute(process.execPath, [fileURLToPath(new URL("../bin/collab.mjs", import.meta.url)), "--exchange", settings.exchange,
      "post", "--from", "claude", "--to", "nurel", "--subject", "Private bridge request"], { cwd: project, env, signal: t.signal, timeout: 15000 })
    posting.child.stdin.end("Answer this bounded fixture request; start no tasks.")
    const peer = await posting
    assert.equal(peer.stdout, "posted #1\n")
    await writeFile(path.join(directory, "peer-post.json"), JSON.stringify(peer))
    const driven = await run("python3", ["-I", fileURLToPath(new URL("./fixtures/bridge-ui.py", import.meta.url)), "--until", "BRIDGE REPLY COMPLETE", "--", executable, "--session", session],
      { cwd: project, env }, { name: "visible coordinator receives offline request", timeout: 115000, cleanupMs: 5000 })
    await writeFile(path.join(directory, "terminal.bin"), driven.stdout)
    await writeFile(path.join(directory, "terminal-exit.json"), driven.stderr)
    assert.match(driven.stdout, /NurelCode/)
    assert.match(driven.stdout, /TEAM/)
    assert.match(driven.stdout, /BRIDGE REPLY COMPLETE/)
    assert.equal(JSON.parse(driven.stderr.trim().split("\n").at(-1)).exit, 0, "the actual Native TUI exits cleanly")
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(requests.length, 5, "two seed turns and the peer's accept/result/final sequence")
    assert.equal(requests[0].tools.some((item) => item.function.name === "workflow_bridge_reply"), false)
    assert.equal(requests[1].tools.some((item) => item.function.name === "workflow_bridge_reply"), true)
    assert.deepEqual(requests[1].messages.slice(0, requests[0].messages.length), requests[0].messages, "enabling the bridge preserves the original conversation prefix")
    const shown = (await readFile(attachments, "utf8")).trim().split("\n").map(JSON.parse)
    assert.ok(shown.every((sessions) => sessions.includes(session)), "the real TUI publishes its attachment before bridge prompting")
    const messages = await Promise.all((await listMessages(settings)).map((item) => readMessage(settings, item)))
    assert.deepEqual(messages.map((message) => [message.number, message.from, message.to, message.subject, message.refs]), [
      [1, "claude", "nurel", "Private bridge request", undefined],
      [2, "nurel", "claude", "[accept] Private bridge request", "#1"],
      [3, "nurel", "claude", "[result] Private bridge request", "#1"],
    ])
    const state = await readState(project, settings)
    assert.equal(state.delivered, 1)
    assert.deepEqual(state.open, [])
    const observed = (await readFile(events, "utf8")).trim().split("\n").map(JSON.parse)
    const tools = observed.filter((event) => event.type === "message.part.updated").map((event) => event.properties.part)
      .filter((part) => part.type === "tool" && part.tool === "workflow_bridge_reply" && part.state.status === "completed")
    assert.deepEqual([...new Set(tools.map((part) => part.state.input.kind))].sort(), ["accept", "result"])
    const delivered = observed.filter((event) => event.type === "message.part.updated").map((event) => event.properties.part)
      .find((part) => part.type === "text" && part.text.includes('<bridge-message id="1"'))
    assert.ok(delivered, "the actual Native user part contains the delivered peer request")
    const final = observed.filter((event) => event.type === "message.part.updated").map((event) => event.properties.part)
      .find((part) => part.type === "text" && part.text === "BRIDGE REPLY COMPLETE")
    assert.ok(final, "Native publishes the final reply text")
    assert.ok(observed.some((event) => event.type === "message.updated" && event.properties.info.sessionID === session
      && event.properties.info.role === "assistant" && event.properties.info.time.completed && !event.properties.info.error
      && event.properties.info.parentID === delivered.messageID && event.properties.info.id === final.messageID))
    t.diagnostic(`Private actual bridge runtime evidence: ${directory}`)
  }))
