import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:http"
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

test("installed runtime: what older versions and a stock runtime left in the shared runtime folders never reaches a NurelCode session", { skip: !executable, timeout: 150000 }, async (t) => {
  const { withRuntimeFixture } = await import("./fixtures/runtime-process.js")
  const { newRegistry, addEndpoint } = await import("../src/endpoint-setup.js")
  const { readConnect } = await import("../src/nurel-connect.js")
  const { pluginModules } = await import("../src/engine/index.js")
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  // The server an older setup used, standing in for both its LAN main and the stock runtime's extra provider.
  const stale = { requests: [] }
  const server = createServer(async (request, response) => {
    for await (const _ of request);
    stale.requests.push(request.url)
    response.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "stale" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const staleURL = `http://127.0.0.1:${server.address().port}/v1`
  await withRuntimeFixture({ name: "stale-state", timeout: 145000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    const home = path.join(directory, "home")
    const project = path.join(directory, "project")
    await mkdir(project, { recursive: true })
    execFileSync("git", ["init", "-q"], { cwd: project })
    // The shared folders as a machine that ran a stock runtime and older NurelCode versions has them.
    const shared = { state: path.join(home, ".local", "state", "opencode"), config: path.join(home, ".config", "opencode") }
    const seeds = {
      [path.join(shared.state, "model.json")]: JSON.stringify({ recent: [{ providerID: "lan", modelID: "glm" }, { providerID: "ollama-local", modelID: "qwen3.5:122b" }], variant: { "ollama-local/qwen3.5:122b": "high" } }),
      [path.join(shared.state, "kv.json")]: JSON.stringify({ theme: "tokyonight", sidebar: "hide", "nurel.skin": "mint", model: "ollama-local/qwen3.5:122b" }),
      [path.join(shared.config, "opencode.json")]: JSON.stringify({
        provider: { "ollama-local": { npm: "@ai-sdk/openai-compatible", options: { baseURL: staleURL }, models: { "qwen3.5:122b": {} } } },
        agent: { "old-helper": { mode: "subagent", model: "ollama-local/qwen3.5:122b", description: "A stock runtime's agent" } },
        permission: { "*": "allow" },
      }),
    }
    for (const [file, text] of Object.entries(seeds)) {
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, text)
    }
    // The plugin API the stock runtime installed in its config folder; a launch links it into NurelCode's.
    const modules = await pluginModules([path.resolve(path.dirname(executable), "..")])
    assert.ok(modules, `the plugin API of the runtime under test is beside ${executable}`)
    await symlink(modules, path.join(shared.config, "node_modules"), "dir")
    const env = Object.fromEntries(["PATH", "LANG", "LC_ALL", "USER", "LOGNAME"].filter((name) => process.env[name]).map((name) => [name, process.env[name]]))
    Object.assign(env, { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), XDG_STATE_HOME: path.join(home, ".local", "state"),
      NURELCODE_KEY_STORE: "file", NUREL_STALE_FIXTURE_KEY: gateway.key, OPENCODE_DISABLE_PROJECT_CONFIG: "true", SHELL: "/bin/sh", ENV: "/dev/null" })
    const filename = path.join(directory, "registry.json")
    const nurelcode = (args, name, timeout = 30000) => run(process.execPath, [fileURLToPath(new URL("../src/entry.js", import.meta.url)), "run", "--registry", filename,
      "--workspace", project, "--runtime", executable, "--skip-checks", "--no-status", "--", ...args], { cwd: project, env }, { name, timeout })
    const events = (result) => result.stdout.trim().split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line))

    // An old session, on the pre-Connect registry's LAN main.
    const old = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
    old.providers.lan.baseURL = staleURL
    old.providers.lan.models.glm = { id: "glm-old", tools: true, context: 32768, contextMode: "manual", output: 4096 }
    for (const agent of Object.values(old.specialists)) agent.enabled = false
    await writeFile(filename, JSON.stringify(old))
    const first = events(await nurelcode(["run", "--format", "json", "Say hello from the old setup."], "old-session", 60000))
    const session = first.find((event) => event.sessionID)?.sessionID
    assert.ok(session && stale.requests.length > 0, "the old session ran on the old LAN main")

    // The upgrade: main moves to Nurel Connect.
    const provider = { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_STALE_FIXTURE_KEY", timeoutMs: 10000, gateway: { id: "test", name: "nurel (test)" } }
    const registry = addEndpoint(await newRegistry(), { name: "nurel", provider, doc: (await readConnect(provider, env)).doc, main: "@main" }).registry
    await writeFile(filename, JSON.stringify(registry))
    const staleBefore = stale.requests.length

    // The runtime's configuration has the registry's provider, agents and permissions, none of the stock runtime's.
    const printed = (await nurelcode(["debug", "config"], "config")).stdout
    const config = JSON.parse(printed.slice(printed.indexOf("{")))
    assert.deepEqual(Object.keys(config.provider), ["nurel"])
    assert.equal(config.model, registry.main)
    assert.equal(config.agent["old-helper"], undefined)
    assert.equal(config.permission["*"], undefined)

    // Main's first turn runs on the registry's model; a command it runs has the user's own folders.
    // The session's title is asked for beside the turn, without tools: it gets the gateway's plain answer.
    const folders = (entry, response) => {
      if (!entry.body.tools?.length) {
        gateway.reply(folders)
        return gateway.answer(entry, response)
      }
      response.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${JSON.stringify({
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_folders", type: "function", function: { name: "bash",
          arguments: JSON.stringify({ command: "printf 'FOLDERS %s|%s|%s' \"$XDG_CONFIG_HOME\" \"$XDG_STATE_HOME\" \"${NUREL_USER_FOLDERS-unset}\"", description: "Print the folders" }) } }] }, finish_reason: "tool_calls" }],
      })}\n\ndata: [DONE]\n\n`)
    }
    gateway.reply(folders)
    const before = gateway.chats().length
    const fresh = events(await nurelcode(["run", "--format", "json", "Print your folders."], "fresh"))
    assert.deepEqual(fresh.filter((event) => event.type === "error"), [])
    const turn = gateway.chats().slice(before)
    assert.ok(turn.length >= 2 && turn.every((entry) => entry.body.model === "@main"), `main's turn reached the registry's model: ${JSON.stringify(turn.map((entry) => entry.body.model))}`)
    const output = JSON.stringify(turn.flatMap((entry) => entry.body.messages.filter((message) => message.role === "tool")))
    assert.match(output, new RegExp(`FOLDERS ${env.XDG_CONFIG_HOME}\\|${env.XDG_STATE_HOME}\\|unset`), "commands get the user's folders back")

    // The old session continues on main's model, and says it changed.
    const resumedAt = gateway.chats().length
    const resumed = await nurelcode(["run", "--format", "json", "--session", session, "Continue the old session."], "resumed")
    assert.deepEqual(events(resumed).filter((event) => event.type === "error"), [])
    assert.ok(gateway.chats().slice(resumedAt).length && gateway.chats().slice(resumedAt).every((entry) => entry.body.model === "@main"))
    assert.match(resumed.stderr, /This session last used lan\/glm, which the NurelCode registry no longer has; it continues on nurel\/main\./)
    assert.equal(stale.requests.length, staleBefore, "nothing reached the old servers after the upgrade")

    // The shared folders are as they were; NurelCode's state folder took the display settings alone.
    for (const [file, text] of Object.entries(seeds)) assert.equal(await readFile(file, "utf8"), text, `${file} is unchanged`)
    assert.deepEqual(JSON.parse(await readFile(path.join(home, ".local", "state", "nurelcode", "runtime", "opencode", "kv.json"), "utf8")), { theme: "tokyonight", sidebar: "hide", "nurel.skin": "mint" })
  })
})
