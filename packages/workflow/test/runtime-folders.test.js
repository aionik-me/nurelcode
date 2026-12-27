import { test } from "node:test"
import assert from "node:assert/strict"
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { RUNTIME, RUNTIME_FILES, restoreUserFolders, runtimeDatabase, runtimeEnv, runtimeFolders } from "../src/engine/index.js"
import { describeBrought, prepareRuntimeFolders, staleRuntimeState } from "../src/runtime-folders.js"
import { removeLast } from "./fixtures/remove-last.js"

const home = async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-runtime-folders-"))
  removeLast(t, folder)
  return folder
}
const write = async (file, value) => {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, typeof value === "string" ? value : JSON.stringify(value))
}

test("a launched runtime keeps its state, settings, data and cache in NurelCode's folders, and its plugins give the user's own back", async (t) => {
  const user = await home(t)
  const own = { state: path.join(user, ".local", "state", "nurelcode", "runtime"), config: path.join(user, ".config", "nurelcode", "runtime"),
    data: path.join(user, ".local", "share", "nurelcode", "runtime"), cache: path.join(user, ".cache", "nurelcode", "runtime") }
  // A new install: no shared data folder to bring along, so data and cache are NurelCode's at once.
  assert.deepEqual(runtimeFolders({ HOME: user }), {
    state: { shared: path.join(user, ".local", "state", "opencode"), own: path.join(own.state, "opencode") },
    config: { shared: path.join(user, ".config", "opencode"), own: path.join(own.config, "opencode") },
    data: { shared: path.join(user, ".local", "share", "opencode"), own: path.join(own.data, "opencode"), active: path.join(own.data, "opencode") },
    cache: { shared: path.join(user, ".cache", "opencode"), own: path.join(own.cache, "opencode"), active: path.join(own.cache, "opencode") },
  })
  // As the runtime finds them: the variables place both; a relative one, which the spec ignores, does not.
  assert.equal(runtimeFolders({ HOME: user, XDG_STATE_HOME: "/xdg/state", XDG_CONFIG_HOME: "relative" }).state.own, "/xdg/state/nurelcode/runtime/opencode")
  assert.equal(runtimeFolders({ HOME: user, XDG_CONFIG_HOME: "relative" }).config.shared, path.join(user, ".config", "opencode"))
  assert.equal(runtimeFolders({}), undefined)

  const env = runtimeEnv({ HOME: user, XDG_CONFIG_HOME: path.join(user, ".config"), XDG_CACHE_HOME: path.join(user, ".cache"), NUREL_USER_FOLDERS: "inherited" }, { cwd: "/project", ownFolders: true })
  assert.deepEqual([env.XDG_STATE_HOME, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_CACHE_HOME], [own.state, own.config, own.data, own.cache])
  assert.deepEqual(JSON.parse(env.NUREL_USER_FOLDERS), { XDG_STATE_HOME: null, XDG_CONFIG_HOME: path.join(user, ".config"), XDG_DATA_HOME: null, XDG_CACHE_HOME: path.join(user, ".cache") }, "the user's own values, not an inherited note")
  assert.equal(env.OPENCODE_DB, path.join(own.data, "opencode.db"), "the database stays where it was, named")
  const plain = runtimeEnv({ HOME: user, XDG_STATE_HOME: "/mine", NUREL_USER_FOLDERS: "inherited" }, { cwd: "/project" })
  assert.deepEqual([plain.XDG_STATE_HOME, plain.XDG_CONFIG_HOME, plain.NUREL_USER_FOLDERS], ["/mine", undefined, undefined], "without ownFolders the folders stay the user's")

  // Inside the runtime (process.env there): the user's values come back once, an unset one unset again.
  restoreUserFolders(env)
  assert.deepEqual([env.XDG_STATE_HOME, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_CACHE_HOME, env.NUREL_USER_FOLDERS], [undefined, path.join(user, ".config"), undefined, path.join(user, ".cache"), undefined])
  assert.equal("XDG_DATA_HOME" in env, false, "an unset one is unset, not empty")
  const outside = { XDG_STATE_HOME: "/kept" }
  restoreUserFolders(outside)
  assert.deepEqual(outside, { XDG_STATE_HOME: "/kept" }, "a process not started on NurelCode's folders keeps its own")
})

test("the first launch on NurelCode's folders brings display settings and themes, never model picks, and links the plugin API", async (t) => {
  const user = await home(t)
  const env = { HOME: user }
  const folders = runtimeFolders(env)
  await write(path.join(folders.state.shared, "kv.json"), { theme: "tokyonight", sidebar: "hide", thinking_mode: "show", "nurel.skin": "mint", "nurel.welcome": true,
    plugin_enabled: { "nurel-workflow": false }, model: "lan/glm", recent_model: "ollama-local/qwen3.5:122b" })
  await write(path.join(folders.state.shared, "model.json"), { recent: [{ providerID: "lan", modelID: "glm" }], variant: { "lan/glm": "high" } })
  await write(path.join(folders.config.shared, "themes", "custom.json"), { theme: {} })
  await write(path.join(folders.config.shared, "opencode.json"), { provider: { "ollama-local": {} } })
  const modules = path.join(user, "runtime", "node_modules")
  await write(path.join(modules, "@opencode-ai", "plugin", "package.json"), { version: RUNTIME.version })

  const brought = await prepareRuntimeFolders(env, modules)
  assert.deepEqual(brought, { settings: 5, themes: 1 })
  assert.equal(describeBrought(brought), "The runtime keeps its state and settings in NurelCode's own folders now: 5 UI settings and 1 theme came along, never a model pick",
    "what an update says it did (src/update.js)")
  const settings = path.join(folders.state.own, "kv.json")
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), { theme: "tokyonight", sidebar: "hide", thinking_mode: "show", "nurel.skin": "mint", "nurel.welcome": true })
  await assert.rejects(lstat(path.join(folders.state.own, "model.json")), { code: "ENOENT" }, "remembered models stay behind")
  await assert.rejects(lstat(path.join(folders.config.own, "opencode.json")), { code: "ENOENT" }, "the shared configuration stays behind")
  assert.deepEqual(JSON.parse(await readFile(path.join(folders.config.own, "themes", "custom.json"), "utf8")), { theme: {} })
  assert.equal(await readlink(path.join(folders.config.own, "node_modules")), modules)
  assert.deepEqual(JSON.parse(await readFile(path.join(folders.config.own, "package.json"), "utf8")), { dependencies: { "@opencode-ai/plugin": RUNTIME.version } })
  assert.deepEqual(JSON.parse(await readFile(path.join(folders.config.own, "package-lock.json"), "utf8")).packages[""].dependencies, { "@opencode-ai/plugin": RUNTIME.version })

  // Once only: NurelCode's own settings and themes are never replaced; a dangling link is made again.
  await writeFile(settings, JSON.stringify({ theme: "matrix" }))
  await write(path.join(folders.config.shared, "themes", "later.json"), {})
  await rm(path.join(folders.config.own, "node_modules"))
  await symlink(path.join(user, "moved"), path.join(folders.config.own, "node_modules"), "dir")
  assert.deepEqual(await prepareRuntimeFolders(env, modules), { settings: 0, themes: 0 })
  assert.equal(describeBrought({ settings: 0, themes: 0 }), undefined, "an update with nothing to bring says nothing")
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), { theme: "matrix" })
  await assert.rejects(lstat(path.join(folders.config.own, "themes", "later.json")), { code: "ENOENT" })
  assert.equal(await readlink(path.join(folders.config.own, "node_modules")), modules)

  // A new machine: nothing to bring, an empty settings file all the same.
  const fresh = await home(t)
  await prepareRuntimeFolders({ HOME: fresh }, undefined)
  assert.deepEqual(JSON.parse(await readFile(path.join(runtimeFolders({ HOME: fresh }).state.own, "kv.json"), "utf8")), {})
})

test("doctor names the shared runtime state NurelCode ignores, and ~/.opencode's settings the runtime still reads", async (t) => {
  const user = await home(t)
  const env = { HOME: user }
  const registry = { providers: { nurel: { models: { main: {} } } } }
  assert.equal(await staleRuntimeState(env, registry), "", "a machine without any says nothing")
  const folders = runtimeFolders(env)
  await write(path.join(folders.state.shared, "model.json"), { recent: [{ providerID: "nurel", modelID: "main" }, { providerID: "lan", modelID: "glm" }], favorite: [{ providerID: "lan", modelID: "glm" }] })
  await write(path.join(folders.config.shared, "opencode.json"), { $schema: "x", provider: { "ollama-local": {} }, agent: { "old-helper": {} }, permission: { "*": "allow" }, mcp: { old: {} }, plugin: ["a"], share: "auto" })
  await write(path.join(folders.config.shared, "agent", "reviewer.md"), "---\n---\n")
  await write(path.join(folders.config.shared, "AGENTS.md"), "rules")
  await write(path.join(user, ".opencode", "opencode.json"), { provider: { extra: {} } })
  const before = await readFile(path.join(folders.config.shared, "opencode.json"), "utf8")
  assert.equal(await staleRuntimeState(env, registry), [
    "Runtime settings from other versions, ignored (NurelCode's runtime keeps its own in ~/.config/nurelcode/runtime and ~/.local/state/nurelcode/runtime):",
    "  ~/.local/state/opencode/model.json: remembered models nurel/main, lan/glm (not in the registry)",
    "  ~/.config/opencode/opencode.json: providers ollama-local; agents old-helper; permissions; MCP servers old; 1 plugin; other settings (share)",
    "  ~/.config/opencode/agent: 1 file",
    "  ~/.config/opencode/AGENTS.md",
    "Runtime settings the runtime still reads in every project (NurelCode cannot turn them off; move what they set into the registry):",
    "  ~/.opencode/opencode.json: providers extra",
    ""].join("\n"))
  assert.equal(await readFile(path.join(folders.config.shared, "opencode.json"), "utf8"), before, "doctor only reads")
})

test("doctor names what the runtime's old shared folders hold that NurelCode's runtime no longer uses, with its size, and removes nothing", async (t) => {
  const user = await home(t)
  const env = { HOME: user }
  const folders = runtimeFolders(env)
  const database = runtimeDatabase(env)
  await write(path.join(folders.data.shared, RUNTIME_FILES.log), "x".repeat(3 * 1048576))
  await write(path.join(folders.data.shared, "log", "2026-01-01T000000.log"), "older")
  await write(database.shared, "stale sessions")
  await write(path.join(folders.cache.shared, "models.json"), "{}")
  assert.equal(await staleRuntimeState(env, {}), "The runtime's snapshots, tool output and logins are still in its old shared folder; the first launch while no NurelCode session runs moves them to ~/.local/share/nurelcode/runtime.\n",
    "while the runtime still uses them, none of them is a leftover, and doctor says when they move")
  // After a launch moved the runtime's data and sessions to NurelCode's own folders (src/runtime.js).
  await mkdir(folders.data.own, { recursive: true })
  await write(database.own, "sessions")
  assert.equal(await staleRuntimeState(env, {}), [
    "In the runtime's old shared folders, NurelCode's runtime no longer uses these (it keeps its own in ~/.local/share/nurelcode/runtime); remove them to free the space unless a stock runtime still needs them:",
    "  ~/.local/share/opencode/log: 3 MB",
    "  ~/.cache/opencode: under 1 MB",
    "  ~/.local/share/opencode/opencode.db: under 1 MB",
    ""].join("\n"))
  assert.equal(await readFile(database.shared, "utf8"), "stale sessions", "doctor only reads")
})

test("the configuration names main's model and enables the registry's providers alone", () => {
  const registry = { version: 1, main: "lan/glm", providers: { lan: { kind: "openai-compatible", baseURL: "http://127.0.0.1:1/v1", models: { glm: { id: "glm-5", tools: true, context: 32768, contextMode: "manual", output: 4096 } } } }, specialists: {} }
  const config = buildConfig(registry, "/tmp/registry.json", "/tmp", {})
  assert.deepEqual([config.model, config.small_model, config.enabled_providers, config.disabled_providers], ["lan/glm", "lan/glm", ["lan"], []])
})

test("simultaneous project UIs isolate history and stashes, even with shared settings and path aliases", async (t) => {
  const { attachedState } = await import("../src/runtime-folders.js")
  const root = await home(t)
  const env = { HOME: root, XDG_STATE_HOME: path.join(root, "state") }
  const own = runtimeFolders(env).state.own
  for (const name of RUNTIME_FILES.prompts) await write(path.join(own, name), "legacy mixed prompts")
  await write(path.join(own, "kv.json"), { sidebar: "hide" })
  const first = path.join(root, "one", "app")
  const second = path.join(root, "two", "app")
  await mkdir(first, { recursive: true })
  await mkdir(second, { recursive: true })
  await symlink(first, path.join(root, "alias"))
  const open = async (workspace, carried = {}) => attachedState(env, carried, await mkdtemp(path.join(root, "ui-")), workspace)
  const [a, b] = await Promise.all([open(first), open(second, { sidebar: "auto" })])
  const file = (ui, name) => path.join(ui.home, "opencode", name)
  for (const name of RUNTIME_FILES.prompts) {
    assert.equal(await readFile(file(a, name), "utf8"), "")
    await writeFile(file(a, name), "client A")
    assert.equal(await readFile(file(b, name), "utf8"), "")
    await writeFile(file(b, name), "client B")
  }
  const again = await open(path.join(root, "alias"))
  await Promise.all([a.settle(), b.settle(), again.settle()])
  const back = await open(second)
  for (const name of RUNTIME_FILES.prompts) {
    assert.equal(await readFile(file(again, name), "utf8"), "client A")
    assert.equal(await readFile(file(back, name), "utf8"), "client B")
    assert.equal(await readFile(path.join(own, name), "utf8"), "legacy mixed prompts")
    const target = await readlink(file(a, name))
    await rm(target)
    await symlink(path.join(own, name), target)
    await assert.rejects(open(first), /Invalid project history/)
  }
})
