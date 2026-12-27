import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { runGit } from "../src/team-worktree.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

test("installed runtime: disposing a sibling root stops only its automatic sweep", { skip: !executable, timeout: 125000 }, (t) =>
  withRuntimeFixture({ name: "root-native-disposal", timeout: 120000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project", "sibling"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    for (const folder of [project, path.join(directory, "sibling")]) await runGit(folder, ["init", "-q"])
    const registry = teamRegistry()
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    const trace = path.join(directory, "disposal.jsonl")
    const config = buildConfig(registry, filename, project)
    config.plugin = [[new URL("./fixtures/root-disposal-provider.js", import.meta.url).href, { registry: filename, trace, evidence: directory }]]
    config.agent.title = { disable: true }
    config.agent.nurel.permission.root_disposal_probe = "allow"
    await run(executable, ["run", "--format", "json", "--agent", "nurel", "Check isolated root lifecycle"], { cwd: project, env: {
      ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    } }, { timeout: 110000 })
    const rows = (await readFile(trace, "utf8")).trim().split("\n").map(line => JSON.parse(line))
    const verified = rows.find(row => row.type === "verified")
    assert.ok(verified, "actual native teardown and both timer controls passed")
    assert.equal(verified.count, verified.remaining)
    assert.ok(verified.periodicSpanMs >= 9000, "a slow prompt's idle event alone cannot prove periodic polling")
    assert.ok(verified.parentAfter > verified.parentBefore)
    t.diagnostic(JSON.stringify({ boundaries: rows.filter(row => row.directory === path.join(directory, "sibling") && ["disposed-event", "dispose-hook"].includes(row.type)).map(row => row.type), siblingObservations: verified.count, periodicSpanMs: verified.periodicSpanMs, parentBefore: verified.parentBefore, parentAfter: verified.parentAfter }))
  }))
