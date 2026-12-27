import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, writeFile, readFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { withRuntimeFixture, seedRuntimePlugins } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

test("installed runtime replays a mid-task queued user message byte-for-byte", { skip: !executable, timeout: 60000 }, (t) =>
  withRuntimeFixture({ name: t.name, timeout: 60000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    const project = path.join(directory, "project")
    for (const folder of ["config", "data", "state", "cache", "home", "project/.opencode"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    await writeFile(path.join(project, "fixture.txt"), "Fixture data\n")
    const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    registry.specialists = {}
    Object.assign(registry.providers.lan.models.glm, { id: "deepseek-v4.1-flash", context: 524288, contextMode: "manual", generation: { reasoningRetention: "all" } })
    const filename = path.join(directory, "registry.json")
    await saveRegistry(filename, registry)
    const config = buildConfig(registry, filename, project)
    config.agent.title = { disable: true }
    config.agent.summary = { disable: true }
    const queued = "Keep the tests and preserve 日本語."
    const trace = path.join(directory, "requests.jsonl")
    config.plugin.unshift([new URL("./fixtures/cache-layout-provider.js", import.meta.url).href, { trace, queued }])
    const { stdout } = await run(executable, ["run", "--format", "json", "--agent", "nurel", "Read the fixture twice before finishing."], {
      cwd: project, env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
        XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
        OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
    }, { name: "queued-replay", timeout: 40000 })
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(requests.length, 3)
    const first = requests[1].messages.find((message) => message.role === "user" && JSON.stringify(message.content).includes(queued))
    const replay = requests[2].messages.find((message) => message.role === "user" && JSON.stringify(message.content).includes(queued))
    assert.ok(first && replay, "the queued message must reach both actual native provider turns")
    assert.deepEqual(first, replay, "transient queue reminders must not alter the cached user prefix")
    assert.doesNotMatch(JSON.stringify(first), /The user sent the following message/)
    assert.match(stdout, /Queued instruction addressed/)
    assert.deepEqual(requests[2].messages.slice(0, requests[1].messages.length), requests[1].messages, "the entire earlier rendered prefix stays byte-for-byte identical")
    const sessionID = stdout.trim().split("\n").map(JSON.parse).find((event) => event.sessionID)?.sessionID
    assert.ok(sessionID)
    const resumed = buildConfig(registry, filename, project)
    resumed.agent.title = { disable: true }
    resumed.agent.summary = { disable: true }
    resumed.plugin.unshift([new URL("./fixtures/cache-layout-provider.js", import.meta.url).href, { trace }])
    await run(executable, ["run", "--format", "json", "--agent", "nurel", "--session", sessionID, "Check the retained instruction."], {
      cwd: project, env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
        XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
        OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(resumed) },
    }, { name: "queued-resume", timeout: 15000 })
    const after = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse).at(-1)
    assert.deepEqual(after.messages.slice(0, requests[2].messages.length), requests[2].messages, "process restart preserves the original cached prefix")
  }))

test("installed runtime shares static system bytes across separate workspace paths", { skip: !executable, timeout: 60000 }, (t) =>
  withRuntimeFixture({ name: t.name, timeout: 60000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["config", "data", "state", "cache", "home", "project/.opencode", "other-project"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    registry.specialists = {}
    Object.assign(registry.providers.lan.models.glm, { id: "deepseek-v4.1-flash", context: 524288, contextMode: "manual" })
    const filename = path.join(directory, "registry.json")
    await saveRegistry(filename, registry)
    const trace = path.join(directory, "requests.jsonl")
    for (const folder of ["project", "other-project"]) {
      const config = buildConfig(registry, filename, path.join(directory, folder))
      config.agent.title = { disable: true }
      config.agent.summary = { disable: true }
      config.plugin.unshift([new URL("./fixtures/cache-layout-provider.js", import.meta.url).href, { trace }])
      await run(executable, ["run", "--format", "json", "--agent", "nurel", "Confirm readiness."], {
        cwd: path.join(directory, folder), env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
          XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
          OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
      }, { name: folder, timeout: 15000 })
    }
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse)
    assert.equal(requests.length, 2)
    for (const request of requests) {
      const system = request.messages.filter((message) => message.role === "system")
      assert.equal(system.length, 1, "preserve the runtime's single system role for llama.cpp template compatibility")
      assert.match(system[0].content, /^You work on this project directly with your own tools/)
      assert.doesNotMatch(system[0].content, /Working directory:|Today's date:/)
      const user = request.messages.find((message) => message.role === "user")
      assert.ok(user.content.includes(`Working directory: ${directory}/`))
      assert.match(user.content, /^You are powered by[\s\S]*Today's date:/)
      assert.ok(request.tools.some((tool) => tool.function.name === "read"), "tools remain enabled after system layout")
    }
    assert.equal(requests[0].messages[0].content, requests[1].messages[0].content, "all system bytes are shared across workspace paths")
    assert.deepEqual(requests[0].tools, requests[1].tools, "the actual native tool schemas remain stable across workspace paths")
  }))
