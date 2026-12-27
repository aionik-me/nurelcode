import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile } from "node:fs/promises"
import path from "node:path"
import { cli, CAPABILITIES, VERSION_VARIABLE } from "../src/engine/index.js"
import { privateEnvironment } from "../src/privacy.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

test("installed runtime: detached terminals cancel reconnects and active terminals retain their queued input", { skip: !executable, timeout: 45000 }, (t) =>
  withRuntimeFixture({ name: "terminal-transport", timeout: 45000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data", "state", "cache", "project"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const trace = path.join(directory, "terminal-transport.json")
    const result = await run(executable, cli.config(), { cwd: path.join(directory, "project"), env: {
      ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
      XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), [VERSION_VARIABLE]: CAPABILITIES.version,
      OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify({ share: "disabled", autoupdate: false,
        plugin: [[new URL("./fixtures/terminal-transport-provider.js", import.meta.url).href, { trace }]] }),
    } }, { name: "terminal transport", timeout: 30000, stdout: "file" })
    assert.equal(result.code, 0)
    const recorded = JSON.parse(await readFile(trace, "utf8"))
    assert.deepEqual(recorded.cases.map((item) => [item.action, item.passed]), [["detach", true], ["close", true], ["exit", true], ["reconnect", true], ["dispose", true]])
    assert.equal(recorded.eventListenersAfterDispose, 0)
    assert.equal(recorded.openedAfterDispose, false, "a disposed transport cannot attach another terminal")
    assert.deepEqual(recorded.cases.filter((item) => item.action !== "close").flatMap((item) => item.http).filter((method) => method === "DELETE"), [], "detach and disposal leave remote shells running")
    assert.equal(recorded.cases.find((item) => item.action === "close").http.filter((method) => method === "DELETE").length, 1, "close still removes the remote shell")
  }))
