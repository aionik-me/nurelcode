import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

test("headless team runs admit the resolved default agent and retain explicit agent selection", { skip: !executable, timeout: 65000 }, async (t) => {
  const { withRuntimeFixture, seedRuntimePlugins } = await import("./fixtures/runtime-process.js")
  const { newRegistry, addEndpoint } = await import("../src/endpoint-setup.js")
  const { readConnect } = await import("../src/nurel-connect.js")
  const { teamStore } = await import("../src/team-store.js")
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  await withRuntimeFixture({ name: "headless-team", timeout: 60000, signal: t.signal, runtime: executable,
    keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project"])
      await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory, process.env.NURELCODE_TEST_PLUGIN_MODULES?.split(path.delimiter))
    const project = path.join(directory, "project")
    execFileSync("git", ["init", "-q"], { cwd: project })
    const env = Object.fromEntries(["PATH", "LANG", "LC_ALL", "USER", "LOGNAME"].filter((name) => process.env[name]).map((name) => [name, process.env[name]]))
    for (const [name, folder] of Object.entries({ HOME: "home", XDG_CONFIG_HOME: "config", XDG_DATA_HOME: "data", XDG_STATE_HOME: "state", XDG_CACHE_HOME: "cache" }))
      env[name] = path.join(directory, folder)
    Object.assign(env, { OPENCODE_TEST_HOME: path.join(directory, "test-home"), OPENCODE_DISABLE_PROJECT_CONFIG: "true",
      NURELCODE_KEY_STORE: "file", NUREL_HEADLESS_FIXTURE_KEY: gateway.key, SHELL: "/bin/sh", ENV: "/dev/null" })
    const provider = { kind: "nurel", baseURL: gateway.url + "/v1", apiKeyEnv: "NUREL_HEADLESS_FIXTURE_KEY", timeoutMs: 10000,
      gateway: { id: "test", name: "nurel (test)" } }
    const registry = addEndpoint(await newRegistry(), { name: "nurel", provider, doc: (await readConnect(provider, env)).doc, main: "@main" }).registry
    registry.specialists["private-coder"] = { kind: "agent", role: "coder", enabled: true, model: "nurel/coder", description: "Private coder", steps: 10, paths: ["src/**"] }
    registry.specialists["private-chat"] = { kind: "agent", role: "primary", enabled: true, model: "nurel/main", description: "Private chat agent", steps: 10 }
    const filename = path.join(directory, "registry.json")
    for (const [selected, explicit] of [["nurel", undefined], ["private-chat", undefined], ["private-chat", "nurel"]]) {
      registry.defaultAgent = selected
      await writeFile(filename, JSON.stringify(registry))
      const saved = await readFile(filename, "utf8")
      const first = gateway.chats().length
      // The first answer calls a real coordinator-only tool. The next completes
      // the turn, proving both provider admission and task-management authority.
      gateway.reply((_entry, response) => response.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${JSON.stringify({
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_status", type: "function", function: { name: "workflow_task_status", arguments: "{}" } }] }, finish_reason: "tool_calls" }],
      })}\n\ndata: [DONE]\n\n`))
      const result = await run(process.execPath, [fileURLToPath(new URL("../src/entry.js", import.meta.url)), "run", "--registry", filename,
        "--workspace", project, "--runtime", executable, "--skip-checks", "--no-status", "--", "run", "--format", "json",
        ...(explicit ? ["--agent", explicit] : []), "Check the private task status, then reply ok."], { cwd: project, env }, { name: `headless-${selected}-${explicit ?? "default"}`, timeout: 15000 })
      await writeFile(path.join(directory, `headless-${selected}-${explicit ?? "default"}.stdout.jsonl`), result.stdout)
      const events = result.stdout.trim().split("\n").map((line) => JSON.parse(line))
      // Some runtime profiles exit zero even when they emit an error event.
      assert.deepEqual(events.filter((event) => event.type === "error"), [])
      assert.ok(events.some((event) => event.type === "text" && event.part.text === "ok"))
      const chats = gateway.chats().slice(first)
      assert.equal(chats.length, 2)
      const statusMessage = chats.at(-1).body.messages.find((message) => message.role === "tool")
      assert.ok(statusMessage, "the coordinator-only tool actually ran")
      const statusRows = JSON.parse(statusMessage.content)
      assert.ok(Array.isArray(statusRows), "no-argument workflow_task_status returns an array")
      assert.deepEqual(statusRows.filter((entry) => entry.id), [], "no active task rows")
      assert.equal(statusRows.find((entry) => entry.requestCap)?.requestCap?.mode, "investigation", "scoped request summary returned")
      const store = await teamStore(project)
      const actor = await store.actor({ sessionID: events[0].sessionID, directory: project })
      assert.equal(actor.role, "coordinator")
      assert.ok(chats.every((entry) => entry.headers["x-nurel-agent"] === `${actor.sessionID}/${explicit ?? selected}`))
      assert.deepEqual(await store.records("attached").list(), [], "a headless turn creates no terminal UI attachment")
      assert.equal(await readFile(filename, "utf8"), saved, "agent admission does not edit the registry")
    }
  })
})

test("L26/S49: headless run recognizes /team build with spaces and embedded quotes and /team more, while deliberately quoted args and stdin stay ordinary investigation input", { skip: !executable, timeout: 90000 }, async (t) => {
  const { createHash } = await import("node:crypto")
  const { spawn } = await import("node:child_process")
  const { withRuntimeFixture, seedRuntimePlugins } = await import("./fixtures/runtime-process.js")
  const { newRegistry, addEndpoint } = await import("../src/endpoint-setup.js")
  const { readConnect } = await import("../src/nurel-connect.js")
  const { teamStore } = await import("../src/team-store.js")
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  await withRuntimeFixture({ name: "headless-team-commands", timeout: 85000, signal: t.signal, runtime: executable,
    keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project"])
      await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory, process.env.NURELCODE_TEST_PLUGIN_MODULES?.split(path.delimiter))
    const project = path.join(directory, "project")
    execFileSync("git", ["init", "-q"], { cwd: project })
    const env = Object.fromEntries(["PATH", "LANG", "LC_ALL", "USER", "LOGNAME"].filter((name) => process.env[name]).map((name) => [name, process.env[name]]))
    for (const [name, folder] of Object.entries({ HOME: "home", XDG_CONFIG_HOME: "config", XDG_DATA_HOME: "data", XDG_STATE_HOME: "state", XDG_CACHE_HOME: "cache" }))
      env[name] = path.join(directory, folder)
    Object.assign(env, { OPENCODE_TEST_HOME: path.join(directory, "test-home"), OPENCODE_DISABLE_PROJECT_CONFIG: "true",
      NURELCODE_KEY_STORE: "file", NUREL_HEADLESS_FIXTURE_KEY: gateway.key, SHELL: "/bin/sh", ENV: "/dev/null" })
    const provider = { kind: "nurel", baseURL: gateway.url + "/v1", apiKeyEnv: "NUREL_HEADLESS_FIXTURE_KEY", timeoutMs: 10000,
      gateway: { id: "test", name: "nurel (test)" } }
    const registry = addEndpoint(await newRegistry(), { name: "nurel", provider, doc: (await readConnect(provider, env)).doc, main: "@main" }).registry
    registry.specialists["private-coder"] = { kind: "agent", role: "coder", enabled: true, model: "nurel/coder", description: "Private coder", steps: 10, paths: ["src/**"] }
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    const entry = fileURLToPath(new URL("../src/entry.js", import.meta.url))
    const store = await teamStore(project)
    const readSession = (sessionID) => store.records("requests").read(`${createHash("sha256").update(sessionID).digest("hex").slice(0, 32)}.json`)

    // 1. Real /team build argument with spaces and embedded double quotes.
    const buildRun = await run(process.execPath, [entry, "run", "--registry", filename, "--workspace", project, "--runtime", executable,
      "--skip-checks", "--no-status", "--", "run", "--format", "json", '/team build Fix "auth" leaks'], { cwd: project, env }, { name: "headless-build", timeout: 20000 })
    const buildEvents = buildRun.stdout.trim().split("\n").map((line) => JSON.parse(line))
    const buildSession = buildEvents[0].sessionID
    const buildState = await readSession(buildSession)
    const buildReq = buildState?.requests?.[buildState.current?.requestID]
    assert.equal(buildReq?.mode, "build", `expected build mode, got ${JSON.stringify(buildState)}`)
    assert.equal(buildReq?.scope, 'Fix "auth" leaks', "exact scope preserved after unwrapping")
    assert.equal(Object.values(buildState.receipts ?? {}).filter((r) => r.action === "build").length, 1, "persisted build receipt")

    // 2. Unquoted /team more (no spaces) on that same session refills the build request.
    const moreRun = await run(process.execPath, [entry, "run", "--registry", filename, "--workspace", project, "--runtime", executable,
      "--skip-checks", "--no-status", "--", "run", "--format", "json", "--session", buildSession, "/team more"], { cwd: project, env }, { name: "headless-more", timeout: 20000 })
    assert.deepEqual(moreRun.stdout.trim().split("\n").map((line) => JSON.parse(line)).filter((event) => event.type === "error"), [])
    const moreState = await readSession(buildSession)
    assert.equal(moreState.requests[buildReq.id].batchCount, 2, "/team more opened batch 2")
    assert.equal(Object.values(moreState.receipts ?? {}).filter((r) => r.action === "more").length, 1, "persisted more receipt")

    // 3. Deliberately quoted positional argument stays ordinary investigation input (NOT a command).
    const quotedRun = await run(process.execPath, [entry, "run", "--registry", filename, "--workspace", project, "--runtime", executable,
      "--skip-checks", "--no-status", "--", "run", "--format", "json", '"/team build Not a command"'], { cwd: project, env }, { name: "headless-quoted", timeout: 20000 })
    const quotedSession = quotedRun.stdout.trim().split("\n").map((line) => JSON.parse(line))[0].sessionID
    const quotedState = await readSession(quotedSession)
    assert.equal(quotedState.requests[quotedState.current.requestID].mode, "investigation", "deliberately quoted positional arg stayed investigation")
    assert.deepEqual(quotedState.receipts ?? {}, {}, "no command receipt for deliberately quoted arg")

    // 4. Stdin input starting with quoted "/team build ..." (no positional arg) stays investigation.
    const stdinOutput = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [entry, "run", "--registry", filename, "--workspace", project, "--runtime", executable,
        "--skip-checks", "--no-status", "--", "run", "--format", "json"], { cwd: project, env, stdio: ["pipe", "pipe", "pipe"] })
      let out = ""
      child.stdout.on("data", (chunk) => { out += chunk })
      child.on("error", reject)
      child.on("close", (code) => code === 0 ? resolve(out) : reject(new Error(`stdin run exited ${code}`)))
      child.stdin.end('"/team build From stdin"\n')
    })
    const stdinSession = stdinOutput.trim().split("\n").map((line) => JSON.parse(line))[0].sessionID
    const stdinState = await readSession(stdinSession)
    assert.equal(stdinState.requests[stdinState.current.requestID].mode, "investigation", "quoted stdin input stayed investigation")
    assert.deepEqual(stdinState.receipts ?? {}, {}, "no command receipt for quoted stdin input")
  })
})
