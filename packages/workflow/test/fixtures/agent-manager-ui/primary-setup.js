import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../../../src/config.js"
import { readyPlugins } from "../../../src/plugins/catalog.js"
import { prepareTui } from "../../../src/tui-config.js"
import { runtimeEnv } from "../../../src/engine/index.js"
import { runGit } from "../../../src/team-worktree.js"

// Extend the existing private PTY setup; no endpoint or live registry is read.
const directory = process.argv[2]
const project = path.join(directory, "project")
const filename = path.join(directory, "registry.json")
const registry = JSON.parse(await readFile(filename, "utf8"))
const failure = process.argv[3] === "setup-failure"
const cloud = process.argv[3] === "openrouter-switch"
const env = JSON.parse(await readFile(path.join(directory, "environment.json"), "utf8"))
const provider = registry.providers.lan
provider.parallelSlots = 3
provider.models.glm.slot = 0
provider.models.primary = { ...provider.models.glm, id: "fixture-primary", name: "Primary chat fixture" }
provider.models.reviewer = { ...provider.models.glm, id: "fixture-reviewer", slot: 1 }
provider.models.coder = { ...provider.models.glm, id: "fixture-coder", slot: 2 }
registry.specialists["code-review"] = { ...registry.specialists["code-review"], enabled: true, model: "lan/reviewer" }
registry.specialists.thinker = { enabled: true, kind: "agent", role: "primary", model: "lan/primary", description: "Primary chat fixture" }
registry.specialists["fixture-coder"] = { enabled: true, kind: "agent", role: "coder", model: "lan/coder", profile: "Isolated fixture coder" }
if (cloud) {
  registry.providers.openrouter.baseURL = "https://openrouter-fixture.invalid/api/v1"
  registry.providers.openrouter.models.primary = { id: "vendor/primary-with/slashes:free", name: "OpenRouter primary fixture", tools: true,
    context: 32768, contextMode: "manual", output: 8192 }
  registry.specialists.thinker.model = "openrouter/primary"
  env.OPENROUTER_API_KEY = "fixture-not-a-real-key"
}
if (process.argv[3] === "cards") {
  // Mission control's team, as a setup leaves it: a server under a generic name, a text-to-image
  // helper off on its model and an image-to-text helper off without one (a vision model waits for
  // it), and two council members. Its probes and model lists reach no port of this machine.
  registry.providers.ollama = { ...registry.providers.ollama, baseURL: "http://fixture.invalid:11434/v1", models: { eyes: { id: "fixture-eyes", name: "Fixture eyes", vision: true } } }
  registry.providers["image-local"] = { ...registry.providers["image-local"], baseURL: "http://fixture.invalid:8085/v1", models: { painter: { id: "fixture-painter", name: "Fixture painter", image: true } } }
  registry.providers.server = { kind: "openai-compatible", baseURL: "http://fixture.invalid:8001/v1", models: { remote: { id: "fixture-remote", tools: true } } }
  registry.specialists["text-to-image"].model = "image-local/painter"
  registry.council = { members: { sage: { enabled: true, description: "Fixture council member", model: "lan/glm" },
    skeptic: { enabled: true, description: "Second fixture council member", model: "server/remote" } } }
}
if (failure) {
  registry.specialists.thinker.enabled = false
  registry.specialists["code-review"].enabled = false
  registry.team = { merge: "manual", worktreeSetup: "printf 'npm error code EUSAGE\\nnpm error npm ci requires a package-lock.json\\n' >&2; exit 7" }
  await runGit(project, ["init", "-q"])
  await runGit(project, ["add", "live-window.txt"])
  await runGit(project, ["-c", "user.name=Fixture", "-c", "user.email=fixture@invalid.example", "commit", "-qm", "fixture base"])
}
await writeFile(filename, JSON.stringify(registry))
const config = buildConfig(registry, filename, project, env, new Set(), { terminal: true }, await readyPlugins({ env: { HOME: path.join(directory, "home"), XDG_DATA_HOME: path.join(directory, "data") }, registry: filename }))
config.plugin.unshift([new URL(failure ? "./failure-provider.js" : "./primary-provider.js", import.meta.url).href,
  { trace: path.join(directory, "trace.jsonl"), file: path.join(project, "live-window.txt"), workspace: project, registry: filename, evidence: directory }])
const tui = await prepareTui(registry, {}, true, filename)
const ui = JSON.parse(await readFile(tui.tuiConfig, "utf8"))
ui.plugin.push([new URL("../tui-stress/input.js", import.meta.url).href, { trace: path.join(directory, "keys.jsonl") }])
await writeFile(path.join(directory, "tui.json"), JSON.stringify(ui))
await tui.cleanup()
await writeFile(path.join(directory, "environment.json"), JSON.stringify(runtimeEnv({ ...env, ...tui.env }, { cwd: project, config, tuiConfig: path.join(directory, "tui.json") })), { mode: 0o600 })
