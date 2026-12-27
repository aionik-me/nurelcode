import assert from "node:assert/strict"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import { buildConfig } from "../src/config.js"
import { applyReaFeature } from "../src/rea-config.js"
import { saveReaSettings } from "../src/rea-settings.js"
import { saveRegistry } from "../src/registry.js"
import { privateEnvironment } from "../src/privacy.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { reaDockerFixture } from "./fixtures/rea-docker-fixture.js"
import { withRuntimeFixture, seedRuntimePlugins } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

test("installed runtime scopes optional REA to its native child, preserves main tool schemas, exports evidence and settles its owned container", { skip: !executable, timeout: 60000 }, (t) =>
  withRuntimeFixture({ name: t.name, timeout: 60000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["config", "data", "state", "cache", "home", "project/.opencode"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    await writeFile(path.join(project, "bundle.js"), "export const answer = 42\n")
    const registry = teamRegistry()
    const coder = registry.specialists["glm-coder"]
    delete registry.specialists["glm-coder"]
    registry.specialists["project-check"] = { ...registry.specialists["code-review"], model: coder.model }
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    const filename = path.join(directory, "registry.json")
    await saveRegistry(filename, registry)
    const docker = await reaDockerFixture(directory)
    const traces = []
    for (const mode of ["disabled", "ordinary", "investigate"]) {
      const enabled = mode !== "disabled"
      await saveReaSettings(project, enabled ? { version: 1, enabled, agent: "code-review", image: "sha256:" + "a".repeat(64), timeoutMs: 15000 } : { version: 1, enabled })
      const config = await applyReaFeature(buildConfig(registry, filename, project), registry, project)
      config.agent.title = { disable: true }
      config.agent.summary = { disable: true }
      const plugin = config.plugin.find((entry) => entry[0].endsWith("/rea-plugin.js"))
      if (plugin) plugin[1].runtime = { docker: docker.executable, uid: 501, gid: 20 }
      const trace = path.join(directory, `requests-${mode}.jsonl`)
      config.plugin.unshift([new URL("./fixtures/rea-provider.js", import.meta.url).href, { trace, enabled, reviewOnly: mode === "ordinary" }])
      const result = await run(executable, ["run", "--format", "json", "--agent", "nurel", enabled ? "Run the bounded REA investigation." : "Confirm readiness."], {
        cwd: project, env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
          XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
          OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_DISABLE_EXTERNAL_SKILLS: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
      }, { name: `rea-${mode}`, timeout: 25000 })
      traces.push((await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse))
      assert.match(result.stdout, mode === "ordinary" ? /Ordinary review collected/ : enabled ? /Collected REA evidence/ : /Baseline finished/)
      if (mode !== "investigate") await assert.rejects(readFile(docker.log), { code: "ENOENT" })
    }
    const main = traces[2].filter((item) => item.slot === 0)
    const child = traces[2].filter((item) => item.slot === 1)
    const other = traces[2].filter((item) => item.slot === 2)
    assert.equal(main.length, 5)
    assert.equal(child.length, 5)
    assert.equal(other.length, 1)
    assert.deepEqual(main[0].body.tools, traces[0][0].body.tools, "enabled feature must not leak REA schemas into main")
    const names = (item) => item.body.tools.map((tool) => tool.function.name)
    for (const item of main.concat(other)) assert.ok(names(item).every((name) => !name.startsWith("workflow_rea_")))
    assert.deepEqual(names(child[0]).filter((name) => name.startsWith("workflow_rea_")).sort(), ["workflow_rea_call", "workflow_rea_catalog", "workflow_rea_evidence", "workflow_rea_finish"])
    const wrappers = child[0].body.tools.filter((tool) => tool.function.name.startsWith("workflow_rea_"))
    assert.deepEqual(traces[1].find((item) => item.slot === 1).body.tools.filter((tool) => tool.function.name.startsWith("workflow_rea_")), wrappers)
    const bytes = Buffer.byteLength(JSON.stringify(wrappers))
    assert.ok(bytes < 8192)
    t.diagnostic(`Four REA wrapper schemas: ${bytes} UTF-8 bytes; ordinary review starts no Docker process.`)
    assert.ok(child.every((item) => !names(item).includes("capture_process_scenario")), "upstream full catalog never enters model tool schemas")
    assert.doesNotMatch(JSON.stringify(child.at(-1).body.messages), /Invalid REA|not admitted|Unknown REA|Delegate REA/)
    const toolResults = child.at(-1).body.messages.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content))
    assert.equal(toolResults.length, 4)
    assert.equal(toolResults[0].inputSchema.type, "object")
    assert.deepEqual(toolResults[0].inputSchema.required, ["input_path"])
    assert.equal(toolResults[1].result.structuredContent.evidence_id, "ev_fixture")
    assert.ok(toolResults[2].excerpt.includes("ev_fixture"))
    assert.equal(toolResults[3].exported, true)
    assert.equal(toolResults[3].cleanup.containerStopped, "verified")
    const states = path.join(project, ".nurel", "rea", "state")
    const receipts = await Promise.all((await readdir(states)).filter((file) => file.endsWith(".json")).map(async (file) => JSON.parse(await readFile(path.join(states, file), "utf8"))))
    assert.equal(receipts.length, 1)
    assert.equal(receipts[0].exported, true)
    assert.equal(receipts[0].cleanup.containerStopped, "verified")
    assert.equal(receipts[0].cleanup.providerCleanup, "acknowledged")
    assert.deepEqual(await readdir(docker.containers), [])
    const exported = JSON.parse(await readFile(receipts[0].bundle, "utf8"))
    assert.equal(exported.target, path.join(project, "bundle.js"))
  }))
