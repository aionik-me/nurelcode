import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { outputReserve } from "../src/output-budget.js"
import { saveRegistry } from "../src/registry.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE
const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))

// The runtime clamps output to 32000 and NurelCode cleared that for server-mode models, so the
// coordinator and its reviewers sent no max_tokens at all. Each now sends its role's budget.
test("installed runtime: the coordinator and a reviewer ask for their roles' thinking cap and one large file after it", { skip: !executable, timeout: 240000 }, (t) =>
  withRuntimeFixture({ name: "budget-wire", timeout: 240000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["config", "data/opencode", "state", "cache", "home", "project"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const registry = structuredClone(example)
    registry.providers.lan.baseURL = "http://budget-fixture.invalid/v1"
    // Ornith as the live registry has it, with the thinking cap its Radiance server reported.
    registry.providers.lan.models.glm = { id: "ornith", name: "Ornith", tools: true, reasoning: true, context: 262144, contextMode: "manual", outputMode: "server",
      thinking: { source: "radiance", server: 65536 } }
    registry.specialists["code-review"] = { ...registry.specialists["code-review"], enabled: true, model: "lan/glm", background: true }
    const filename = path.join(directory, "registry.json")
    await saveRegistry(filename, registry)
    const trace = path.join(directory, "requests.jsonl")
    const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
      XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
      OPENCODE_DISABLE_PROJECT_CONFIG: "true" }
    for (const agent of ["nurel", "code-review"]) {
      const config = buildConfig(registry, filename, path.join(directory, "project"), env)
      config.plugin.unshift([new URL("./fixtures/effort-provider.js", import.meta.url).href, { trace, level: agent }])
      const result = await run(executable, ["run", "--format", "json", "--agent", agent, "--", "Record the output budget"],
        { cwd: path.join(directory, "project"), env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } }, { name: agent, timeout: 60000 })
      assert.doesNotMatch(result.stderr, /failed to load plugin|plugin config hook failed/)
    }
    // Only the agents' own turns, not the runtime's title request.
    const turns = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line)).filter((item) => item.body.tools?.length)
    assert.deepEqual(turns.map((item) => [item.level, item.body.thinking_token_budget, item.body.max_completion_tokens]), [["nurel", 32768, undefined], ["code-review", 65536, undefined]])
    // max_tokens is the thinking each may do and the largest file an agent writes in one call, below the room the context leaves.
    assert.deepEqual(turns.map((item) => [item.level, item.body.max_tokens]), [["nurel", 32768 + 32768], ["code-review", 65536 + 32768]])
    for (const item of turns) assert.ok(item.body.max_tokens < 262144 - outputReserve(262144))
  }))
