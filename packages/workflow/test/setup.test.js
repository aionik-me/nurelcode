import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, readdir, writeFile, mkdir, stat, realpath, access, cp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"
import { loadRegistry, saveRegistry, setMainModelID, updateRegistry } from "../src/registry.js"
import { configureSlots } from "../src/slots.js"
import { addAgent, endpointURL } from "../src/agents.js"
import { buildConfig } from "../src/config.js"
import { workflowRoster, workflowStatus } from "../src/status.js"
import { tools } from "../src/mcp.js"
import { locate } from "../src/runtime.js"
import { RUNTIME } from "../src/engine/index.js"
import { removeLast } from "./fixtures/remove-last.js"

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url))
const setup = fileURLToPath(new URL("../../../setup.sh", import.meta.url))
const installer = fileURLToPath(new URL("../../../install", import.meta.url))
const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))

async function temporary(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurelcode-setup-"))
  removeLast(t, directory)
  return directory
}

async function execute(command, args, cwd, env = process.env) {
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
  const output = []
  const errors = []
  child.stdout.on("data", (chunk) => output.push(chunk))
  child.stderr.on("data", (chunk) => errors.push(chunk))
  const [code] = await once(child, "close")
  return { code, output: Buffer.concat(output).toString(), errors: Buffer.concat(errors).toString() }
}

test("video and render help work offline without being mistaken for shell commands or model settings", async (t) => {
  const directory = await temporary(t)
  const filename = path.join(directory, "missing.json")
  const entry = fileURLToPath(new URL("../src/entry.js", import.meta.url))
  for (const topic of ["video", "videos", "media", "generate", "render", "studio", "lora", "loras", "workflow_video"]) {
    const args = topic === "render" ? [topic, "--help"] : ["help", topic]
    const result = await execute(process.execPath, [entry, ...args, "--registry", filename], directory)
    assert.equal(result.code, 0, result.errors)
    assert.ok(result.output.startsWith("nurelcode help " + topic + "\n"))
    assert.match(result.output, /connect loras.*[\s\S]*workflow_video.*[\s\S]*lora_intent[\s\S]*workflow_storyboard[\s\S]*\/screens/)
  }
  const generation = await execute(process.execPath, [entry, "help", "generation"], directory)
  assert.equal(generation.code, 0, generation.errors)
  assert.match(generation.output, /generation set/)
  assert.doesNotMatch(generation.output, /lora_intent/)
  await assert.rejects(stat(filename), { code: "ENOENT" })
})

test("command help covers every workflow subcommand without a registry or live endpoints", async (t) => {
  const directory = await temporary(t)
  const filename = path.join(directory, "missing.json")
  const commands = [
    [], ["agent"], ["agent", "add"], ["agent", "select"], ["agent", "update"], ["agent", "remove"],
    ["model"], ["model", "select"], ["activate"], ["deactivate"], ["init"], ["discover"],
    ["agents"], ["list"], ["doctor"], ["context"], ["config"], ["run"], ["benchmark"],
    ["slots"], ["slots", "configure"],
    ["effort"], ["effort", "show"], ["effort", "set"], ["effort", "reset"], ["effort", "verify"], ["goal"], ["goal", "accept"], ["lessons"], ["lessons", "accept"], ["version"], ["theme"], ["theme", "set"], ["theme", "glyphs"], ["tmux"], ["key"], ["council"],
    ["endpoint"], ["endpoint", "add"], ["machine"], ["machine", "set"], ["update"], ["shortcut"], ["registry"], ["registry", "restore"],
  ]
  for (const command of commands) {
    const result = await execute(process.execPath, [cli, ...command, "-h", "--registry", filename], directory)
    assert.equal(result.code, 0, `${command.join(" ")}: ${result.errors}`)
    assert.equal(result.errors, "")
    assert.match(result.output, /Examples:/)
    const guide = ["tmux", "council"].includes(command[0])
    if (guide) {
      assert.ok(result.output.startsWith(`nurelcode help ${command[0]}\n`))
      assert.doesNotMatch(result.output, /Common options:/)
    }
    if (!guide) {
      assert.match(result.output, /--registry FILE/)
      assert.match(result.output, /--workspace DIR/)
    }
    if (!command.length) assert.match(result.output, /agent update -h/)
    if (command.join(" ") === "tmux") assert.match(result.output, /tmux attach -t myproject.*\n[\s\S]*nurelcode -c continues the last session[\s\S]*explicitly resume or cancel them/)
    if (command.join(" ") === "agent add") assert.match(result.output, /--path DEFINITION\.json/)
    if (command.join(" ") === "agent update") {
      assert.match(result.output, /--steps TURNS/)
      assert.match(result.output, /--model PROVIDER\/ALIAS/)
      assert.match(result.output, /--model-id UPSTREAM_ID/)
      assert.match(result.output, /--url URL --model UPSTREAM_ID/)
      assert.match(result.output, /--avatar PACK/)
    }
    if (command.join(" ") === "agent remove") assert.match(result.output, /returns to nurel automatically/)
    if (command.join(" ") === "council") assert.match(result.output, /\/council[\s\S]*\/btw[\s\S]*workflow_objection_resolve[\s\S]*Completion check[\s\S]*spend cap/)
  }
  const entry = fileURLToPath(new URL("../src/entry.js", import.meta.url))
  const namedHelp = await execute(process.execPath, [entry, "help", "agent", "update", "--registry", filename], directory)
  assert.equal(namedHelp.code, 0, namedHelp.errors)
  assert.match(namedHelp.output, /--model-id UPSTREAM_ID/)
  const shortcut = fileURLToPath(new URL("../../../bin/nurelcode", import.meta.url))
  const shortcutHelp = await execute(shortcut, ["agent", "remove", "--help", "--registry", filename], directory)
  assert.equal(shortcutHelp.code, 0, shortcutHelp.errors)
  assert.match(shortcutHelp.output, /returns to nurel automatically/)
  const invalid = await execute(process.execPath, [cli, "help", "agent", "unknown", "--registry", filename], directory)
  assert.equal(invalid.code, 1)
  assert.match(invalid.errors, /Unknown help topic: agent unknown/)
  assert.doesNotMatch(invalid.errors, /ENOENT/)
  await assert.rejects(stat(filename), { code: "ENOENT" })
})

test("shortcut session options resume through the harness and preserve workspace and native arguments", async (t) => {
  const directory = await temporary(t)
  const filename = path.join(directory, "workflow.json")
  const executable = path.join(directory, "recorder.cjs")
  const data = structuredClone(example)
  data.providers.lan.models.glm.id = "glm-main"
  await saveRegistry(filename, data)
  await writeFile(executable, `#!${process.execPath}\nif (process.argv.includes("--version")) { console.log("${RUNTIME.version}"); process.exit(0) }\nprocess.stdout.write(JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),config:JSON.parse(process.env.OPENCODE_CONFIG_CONTENT),unbuffered:process.env.PYTHONUNBUFFERED ?? null}))\n`, { mode: 0o700 })
  const entry = fileURLToPath(new URL("../src/entry.js", import.meta.url))
  // The default case must not depend on the developer's own PYTHONUNBUFFERED.
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "PYTHONUNBUFFERED"))
  for (const item of [
    { args: ["-s", "ses_resume123"], expected: ["--session", "ses_resume123"] },
    { args: ["--session=ses_resume123"], expected: ["--session", "ses_resume123"] },
    { args: ["-c"], expected: ["--continue"] },
    { args: ["run", "--session", "ses_resume123"], expected: ["--session", "ses_resume123"] },
  ]) {
    const result = await execute(process.execPath, [entry, ...item.args, "--registry", filename, "--workspace", directory, "--opencode", executable, "--skip-checks", "--no-status", "--", "--log-level", "DEBUG"], directory, environment)
    assert.equal(result.code, 0, result.errors)
    const recorded = JSON.parse(result.output)
    assert.deepEqual(recorded.args, [...item.expected, "--log-level", "DEBUG"])
    assert.equal(await realpath(recorded.cwd), await realpath(directory))
    assert.equal(recorded.config.model, "lan/glm")
    assert.equal(recorded.config.default_agent, "nurel")
    // Python output in the bash tool appears while a long command runs, not only when it ends.
    assert.equal(recorded.unbuffered, "1")
    assert.match(recorded.config.agent.nurel.prompt, /grep --line-buffered/)
  }
  const chosen = await execute(process.execPath, [entry, "-c", "--registry", filename, "--workspace", directory, "--opencode", executable, "--skip-checks", "--no-status"], directory, { ...environment, PYTHONUNBUFFERED: "" })
  assert.equal(JSON.parse(chosen.output).unbuffered, "", "an explicit user setting is kept")
  const help = await execute(process.execPath, [entry, "run", "-h", "--registry", path.join(directory, "missing.json")], directory)
  assert.equal(help.code, 0, help.errors)
  assert.match(help.output, /-s, --session/)
  assert.match(help.output, /-c, --continue/)
  assert.match(help.output, /nurelcode -s ses_YOUR_SESSION_ID/)
  const conflicting = await execute(process.execPath, [entry, "-s", "ses_resume123", "-c", "--registry", filename], directory)
  assert.equal(conflicting.code, 1)
  assert.match(conflicting.errors, /Choose --session or --continue/)
})

test("turn budget CLI updates preserve models, slots and activation and reject invalid changes atomically", async (t) => {
  const directory = await temporary(t)
  const filename = path.join(directory, "workflow.json")
  const data = structuredClone(example)
  data.providers.lan.models.glm.id = "glm-main"
  data.specialists["code-review"] = { ...data.specialists["code-review"], enabled: true, model: data.main, steps: 12 }
  data.specialists["project-check"] = { kind: "agent", enabled: false, model: null }
  await saveRegistry(filename, data)
  const run = (args) => execute(process.execPath, [cli, "--registry", filename, ...args], directory)
  const changed = await run(["agent", "update", "code-review", "--steps", "32"])
  assert.equal(changed.code, 0, changed.errors)
  assert.match(changed.output, /Turn budget: 32 model turns/)
  const updated = await loadRegistry(filename)
  assert.deepEqual(updated.providers, data.providers)
  assert.deepEqual(updated.specialists["code-review"], { ...data.specialists["code-review"], steps: 32 })
  assert.equal(buildConfig(updated, filename, directory).agent["code-review"].steps, 32)
  assert.equal((await run(["agent", "update", "project-check", "--steps", "48"])).code, 0)
  assert.deepEqual((await loadRegistry(filename)).specialists["project-check"], { kind: "agent", enabled: false, model: null, steps: 48 })
  const unchanged = await readFile(filename, "utf8")
  for (const value of ["0", "-1", "1.5", "Infinity", "invalid", "9007199254740992"]) {
    assert.equal((await run(["agent", "update", "code-review", `--steps=${value}`])).code, 1)
    assert.equal(await readFile(filename, "utf8"), unchanged)
  }
  for (const args of [
    ["agent", "update", "image-to-text", "--steps", "32"],
    ["agent", "remove", "code-review", "--steps", "32"],
    ["agent", "update", "code-review", "--steps", "64", "--model", "missing/model"],
  ]) {
    assert.equal((await run(args)).code, 1)
    assert.equal(await readFile(filename, "utf8"), unchanged)
  }
  const definition = path.join(directory, "reviewer.json")
  await writeFile(definition, JSON.stringify({ kind: "agent", model: data.main, steps: 10 }))
  assert.equal((await run(["agent", "add", "second-review", "--path", definition, "--steps", "64"])).code, 0)
  assert.equal((await loadRegistry(filename)).specialists["second-review"].steps, 64)
  assert.equal((await run(["agent", "add", "third-review", "--model", data.main])).code, 0)
  assert.equal((await loadRegistry(filename)).specialists["third-review"].steps, 32)
  const moved = await run(["agent", "update", "code-review", "--url", "http://another-host:8080/v1", "--model", "other-main", "--steps", "48"])
  assert.equal(moved.code, 0, moved.errors)
  const destination = await loadRegistry(filename)
  assert.equal(destination.specialists["code-review"].steps, 48)
  assert.equal(destination.specialists["code-review"].prompt, data.specialists["code-review"].prompt)
  assert.equal(destination.specialists["code-review"].enabled, true)
  assert.deepEqual(destination.providers.lan, data.providers.lan)
})

test("endpoint agents persist, select safely, and main models can move between inference services", async (t) => {
  const directory = await temporary(t)
  const filename = path.join(directory, "workflow.json")
  const data = structuredClone(example)
  data.providers.lan.models.glm.id = "glm-main"
  await saveRegistry(filename, data)
  // Run in directory: the choices made are that project's, and it reads them so.
  const run = (args) => execute(process.execPath, [cli, "--registry", filename, ...args], directory)
  const added = await run(["agent", "add", "reviewer", "--url", "http://gpu-one:11434", "--provider-kind", "ollama", "--model", "qwen3.8:27b-mlx", "--reasoning"])
  assert.equal(added.code, 0, added.errors)
  const registry = await loadRegistry(filename, directory)
  assert.equal(registry.providers.reviewer.baseURL, "http://gpu-one:11434/v1")
  assert.equal(registry.providers.reviewer.models.model.id, "qwen3.8:27b-mlx")
  assert.equal(registry.providers.reviewer.models.model.outputMode, "server")
  assert.deepEqual(registry.providers.reviewer.models.model.interleaved, { field: "reasoning_content" })
  assert.equal((await run(["agent", "select", "reviewer"])).code, 0)
  const selected = await loadRegistry(filename, directory)
  const config = buildConfig(selected, filename, directory)
  assert.equal(config.default_agent, "reviewer")
  assert.equal(config.agent.reviewer.mode, "all")
  assert.equal(config.agent.reviewer.permission.read, "allow")
  assert.equal(config.agent.reviewer.permission["*"], "deny")
  assert.equal(config.agent.nurel.permission.task.reviewer, "allow")
  assert.equal(workflowRoster(selected).main.id, "reviewer")
  assert.equal(workflowRoster(selected).main.destination, "gpu-one:11434")
  assert.equal(workflowRoster(selected).coordinator.destination, "192.168.231.21:8080")
  assert.equal(workflowStatus(workflowRoster(selected), { sessionStatus: "busy" }).specialists.find((item) => item.id === "reviewer").status, "running")
  const protectedDisable = await run(["deactivate", "reviewer"])
  assert.equal(protectedDisable.code, 1)
  assert.match(protectedDisable.errors, /select nurel before disabling/)
  assert.equal((await run(["model", "select", "reviewer/model"])).code, 0)
  assert.equal((await loadRegistry(filename, directory)).main, "reviewer/model")
  assert.equal((await run(["agent", "select", "nurel"])).code, 0)
  assert.equal((await run(["deactivate", "reviewer"])).code, 0)
  const failed = await run(["agent", "add", "reviewer", "--model", "reviewer/model"])
  assert.equal(failed.code, 1)
  assert.match(failed.errors, /already exists/)
  assert.match((await run(["agents"])).output, /gpu-one:11434/)
})

test("slot CLI persists routing and background availability while invalid IDs leave settings unchanged", async (t) => {
  const directory = await temporary(t)
  const filename = path.join(directory, "workflow.json")
  const data = structuredClone(example)
  Object.assign(data.providers.lan.models.glm, { id: "glm-main", context: 524288, contextMode: "manual" })
  await saveRegistry(filename, data)
  const run = (args) => execute(process.execPath, [cli, "--registry", filename, ...args], directory)
  const before = await readFile(filename, "utf8")
  assert.equal((await run(["slots", "configure", "--agent", "code-review", "--agent-slot", "0"])).code, 1)
  assert.equal(await readFile(filename, "utf8"), before)
  assert.equal((await run(["slots", "configure", "--agent", "code-review"])).code, 0)
  const selected = await loadRegistry(filename)
  assert.equal(selected.defaultAgent, "nurel")
  assert.equal(selected.providers.lan.models.glm.slot, 0)
  assert.equal(selected.providers.lan.models["code-review-slot-1"].slot, 1)
  assert.equal(selected.providers.lan.models["code-review-slot-1"].context, 524288)
  const listed = await run(["agents"])
  assert.match(listed.output, /Main:.*slot 0/)
  assert.match(listed.output, /code-review.*slot 1.*background available/)
})

test("file imports resolve prompt paths relative to definitions and reject invalid changes atomically", async (t) => {
  const directory = await temporary(t)
  const definition = path.join(directory, "reviewer.json")
  await writeFile(path.join(directory, "prompt.md"), "Find actionable bugs. Do not edit files.")
  await writeFile(definition, JSON.stringify({
    kind: "agent", model: "gpu2/review", promptFile: "prompt.md", background: true,
    provider: { id: "gpu2", kind: "openai-compatible", baseURL: "http://gpu-two:8080/v1", models: { review: { id: "server-model", tools: true } } },
  }))
  const before = JSON.stringify(example)
  const imported = await addAgent(example, "file-review", { path: definition })
  assert.equal(imported.specialists["file-review"].prompt, "Find actionable bugs. Do not edit files.")
  assert.equal(imported.specialists["file-review"].model, "gpu2/review")
  assert.equal(imported.specialists["file-review"].background, true)
  assert.equal(JSON.stringify(example), before)
  await assert.rejects(addAgent(example, "nurel", { path: definition }), /reserved/)
  await assert.rejects(addAgent(example, "__proto__", { path: definition }), /reserved/)
  await assert.rejects(addAgent(example, "reviewer", { url: "http://user:password@host/v1", model: "model" }), /Invalid baseURL/)
  await assert.rejects(addAgent(example, "reviewer", { url: "http://host/v1" }), /requires --model/)
  await assert.rejects(addAgent(example, "reviewer", { model: "missing/alias" }), /Unknown model/)
  assert.equal(endpointURL("https://openrouter.ai", "openrouter"), "https://openrouter.ai/api/v1")
  assert.equal(endpointURL("http://host:8080/custom/v1/", "openai-compatible"), "http://host:8080/custom/v1")
})

test("agent updates preserve roles and isolate shared models; removal restores nurel without deleting destinations", async (t) => {
  const directory = await temporary(t)
  const filename = path.join(directory, "workflow.json")
  const data = structuredClone(example)
  data.providers.ollama.models.qwen = { id: "old-qwen", tools: true, vision: true, reasoning: true, context: 131072, outputMode: "server", serverOutput: 4096 }
  data.providers.ollama.models["tools-only"] = { id: "tools-only", tools: true }
  data.main = "ollama/qwen"
  data.defaultAgent = "code-review"
  data.specialists["code-review"].model = "ollama/qwen"
  data.specialists["code-review"].enabled = true
  data.specialists["image-to-text"].model = "ollama/qwen"
  data.specialists["image-to-text"].enabled = true
  await saveRegistry(filename, data)
  // Run in directory: the choices made are that project's, and it reads them so.
  const run = (args) => execute(process.execPath, [cli, "--registry", filename, ...args], directory)
  const changed = await run(["agent", "update", "code-review", "--model-id", "new-qwen"])
  assert.equal(changed.code, 0, changed.errors)
  const updated = await loadRegistry(filename, directory)
  assert.equal(updated.providers.ollama.models.qwen.id, "old-qwen")
  assert.equal(updated.main, "ollama/qwen")
  assert.equal(updated.specialists["image-to-text"].model, "ollama/qwen")
  assert.equal(updated.defaultAgent, "code-review")
  assert.equal(updated.specialists["code-review"].prompt, data.specialists["code-review"].prompt)
  const changedModel = updated.providers.ollama.models[updated.specialists["code-review"].model.split("/")[1]]
  assert.equal(changedModel.id, "new-qwen")
  assert.equal(changedModel.context, 32768)
  assert.equal(changedModel.serverOutput, undefined)
  assert.equal(changedModel.outputMode, "server")
  const unchanged = await readFile(filename, "utf8")
  for (const args of [
    ["agent", "update", "code-review", "--model", "missing/model"],
    ["agent", "update", "image-to-text", "--model", "ollama/tools-only"],
    ["agent", "update", "code-review", "--model", "ollama/qwen", "--model-id", "other"],
    ["agent", "remove", "nurel"],
    ["agent", "remove", "unknown"],
  ]) {
    assert.equal((await run(args)).code, 1)
    assert.equal(await readFile(filename, "utf8"), unchanged)
  }
  const moved = await run(["agent", "update", "code-review", "--url", "http://other-gpu:11434", "--provider-kind", "ollama", "--model", "new-qwen", "--reasoning"])
  assert.equal(moved.code, 0, moved.errors)
  const destination = await loadRegistry(filename, directory)
  const reference = destination.specialists["code-review"].model.split("/")
  assert.equal(destination.providers[reference[0]].baseURL, "http://other-gpu:11434/v1")
  assert.equal(destination.providers[reference[0]].models[reference[1]].reasoning, true)
  assert.equal(destination.specialists["code-review"].prompt, data.specialists["code-review"].prompt)
  assert.equal(destination.defaultAgent, "code-review")
  assert.deepEqual(destination.providers.ollama, updated.providers.ollama)
  assert.equal((await run(["agent", "update", "code-review", "--model", "ollama/qwen"])).code, 0)
  const beforeRemoval = await loadRegistry(filename, directory)
  const removed = await run(["agent", "remove", "code-review"])
  assert.equal(removed.code, 0, removed.errors)
  assert.match(removed.output, /Selected agent reset to nurel/)
  const after = await loadRegistry(filename, directory)
  assert.equal(after.defaultAgent, "nurel")
  assert.equal(after.specialists["code-review"], undefined)
  assert.deepEqual(after.providers, beforeRemoval.providers)
  const config = buildConfig(after, filename, directory)
  assert.equal(config.agent["code-review"], undefined)
  assert.equal(config.agent.nurel.permission.task["code-review"], undefined)
  assert.equal((await run(["agent", "remove", "image-to-text"])).code, 0)
  assert.deepEqual(tools(await loadRegistry(filename, directory)), [])
})

test("updating a disabled agent preserves activation and validates its model before saving", async (t) => {
  const directory = await temporary(t)
  const filename = path.join(directory, "workflow.json")
  const data = structuredClone(example)
  data.providers.lan.models.glm.id = "main-glm"
  data.providers.ollama.models.vision = { id: "vision", vision: true }
  data.providers.ollama.models.review = { id: "review", tools: true }
  await saveRegistry(filename, data)
  const run = (args) => execute(process.execPath, [cli, "--registry", filename, ...args], directory)
  const rejected = await run(["agent", "update", "image-to-text", "--model", "ollama/review"])
  assert.equal(rejected.code, 1)
  assert.match(rejected.errors, /vision: true/)
  assert.equal((await loadRegistry(filename)).specialists["image-to-text"].model, null)
  assert.equal((await run(["agent", "update", "image-to-text", "--model", "ollama/vision"])).code, 0)
  const changed = await loadRegistry(filename)
  assert.equal(changed.specialists["image-to-text"].enabled, false)
  assert.equal(changed.specialists["image-to-text"].model, "ollama/vision")
})

test("setup creates an idempotent shortcut and shell PATH entry, preserving registry and caller workspace", async (t) => {
  const directory = await temporary(t)
  const tricky = path.join(directory, "bin with 'quotes and $dollars")
  const fake = path.join(directory, "fake opencode's executable")
  const recorder = path.join(directory, "record.cjs")
  await writeFile(recorder, 'console.log(JSON.stringify({ cwd: process.cwd(), config: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT) }))')
  const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`
  await writeFile(fake, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${RUNTIME.version}; exit 0; fi\nexec ${quote(process.execPath)} ${quote(recorder)} "$@"\n`, { mode: 0o755 })
  const startup = path.join(directory, "startup.rc")
  await writeFile(startup, "# user settings\nexport USER_SETTING=preserved\n")
  const filename = path.join(directory, "registry.json")
  const args = ["--registry", filename, "--opencode", fake, "--bin-dir", tricky, "--shell-file", startup, "--no-install", "--skip-probe"]
  const env = { ...process.env }
  delete env.NURELCODE_OPENCODE
  delete env.NURELCODE_REGISTRY
  const first = await execute("sh", [setup, ...args, "--main-url", "http://host:11434", "--main-kind", "ollama", "--main-model", "main-qwen"], directory, env)
  assert.equal(first.code, 0, first.errors)
  // A new setup holds only the server it was given.
  const registry = await loadRegistry(filename)
  assert.deepEqual(Object.keys(registry.providers), ["ollama"])
  assert.equal(registry.main, "ollama/main")
  assert.equal(registry.providers.ollama.kind, "ollama")
  assert.equal(registry.providers.ollama.baseURL, "http://host:11434/v1")
  const saved = await readFile(filename, "utf8")
  const firstShell = await readFile(startup, "utf8")
  const second = await execute("sh", [setup, ...args], directory, env)
  assert.equal(second.code, 0, second.errors)
  assert.equal(await readFile(filename, "utf8"), saved)
  const repeated = await execute("sh", [setup, ...args, "--main-url", "http://host:11434", "--main-kind", "ollama", "--main-model", "main-qwen"], directory, env)
  assert.equal(repeated.code, 0, repeated.errors)
  assert.equal(await readFile(filename, "utf8"), saved)
  const shell = await readFile(startup, "utf8")
  assert.match(shell, /USER_SETTING=preserved/)
  assert.equal(shell, firstShell)
  assert.equal(shell.match(/>>> nurelcode PATH >>>/g).length, 1)
  assert.equal((await stat(filename)).mode & 0o777, 0o600)
  const shortcut = path.join(tricky, "nurelcode")
  assert.deepEqual(await readdir(tricky), ["nurelcode"], "setup without a terminal adds no short command unless --short names one")
  assert.ok((await stat(shortcut)).mode & 0o111)
  assert.equal((await execute("sh", ["-n", shortcut], directory)).code, 0)
  const help = await execute(shortcut, ["help"], directory, env)
  assert.equal(help.code, 0, help.errors)
  assert.match(help.output, /agent add NAME --url URL/)
  const project = path.join(directory, "another project")
  await mkdir(project)
  const launched = await execute(shortcut, ["run", "--skip-checks"], project, env)
  assert.equal(launched.code, 0, launched.errors)
  const captured = JSON.parse(launched.output.trim())
  assert.equal(captured.cwd, await realpath(project))
  assert.equal(captured.config.model, "ollama/main")
  assert.equal(captured.config.provider.ollama.models.main.id, "main-qwen")
  assert.equal(captured.config.autoupdate, false)
  const added = await execute(shortcut, ["agent", "add", "vision", "--url", "http://gpu:11434", "--provider-kind", "ollama", "--model", "vision-model", "--kind", "vision"], project, env)
  assert.equal(added.code, 0, added.errors)
  const invalidSelection = await execute(shortcut, ["agent", "select", "vision"], project, env)
  assert.equal(invalidSelection.code, 1)
  assert.match(invalidSelection.errors, /not a native agent/)
  await execute(shortcut, ["agent", "add", "review", "--model", "ollama/main"], project, env)
  await execute(shortcut, ["agent", "select", "review"], project, env)
  const override = await execute(shortcut, ["run", "--agent", "nurel", "--skip-checks"], project, env)
  assert.equal(override.code, 0, override.errors)
  assert.equal(JSON.parse(override.output.trim()).config.default_agent, "nurel")
  assert.equal((await loadRegistry(filename, project)).defaultAgent, "review", "the agent selected in the project is its own")
  const unresolved = structuredClone(example)
  // Its server check must never reach the example's LAN address.
  unresolved.providers.lan.baseURL = "http://127.0.0.1:1/v1"
  const unresolvedFile = path.join(directory, "unresolved.json")
  await saveRegistry(unresolvedFile, unresolved)
  const bare = await execute(shortcut, [], project, { ...env, NURELCODE_REGISTRY: unresolvedFile })
  assert.equal(bare.code, 1)
  assert.equal(JSON.parse(bare.output)[0].ok, false)
  assert.match(JSON.parse(bare.output)[0].error, /discover.*--select-main/)
  assert.ok(!bare.output.includes("Show this menu"))
  const unrelated = path.join(directory, "unrelated")
  await mkdir(unrelated)
  await writeFile(path.join(unrelated, "nurelcode"), "keep this user command")
  const rejected = await execute("sh", [setup, ...args.map((arg, index) => args[index - 1] === "--bin-dir" ? unrelated : arg)], directory, env)
  assert.equal(rejected.code, 1)
  assert.match(rejected.errors, /Refusing to overwrite/)
  assert.equal(await readFile(path.join(unrelated, "nurelcode"), "utf8"), "keep this user command")
})

test("setup's OpenRouter main takes the catalogue's limits, new or switched to OpenRouter, and the plain default when the catalogue cannot say", async (t) => {
  const directory = await temporary(t)
  const executable = path.join(directory, "opencode")
  await writeFile(executable, `#!/bin/sh\necho ${RUNTIME.version}\n`, { mode: 0o755 })
  // OpenRouter's catalogue as it served it (test/fixtures/openrouter-models.json), at a loopback address the main's URL names.
  const catalogue = await readFile(new URL("./fixtures/openrouter-models.json", import.meta.url), "utf8")
  const server = createServer((request, response) => {
    if (request.url !== "/api/v1/models") return response.writeHead(404).end()
    response.writeHead(200, { "content-type": "application/json" }).end(catalogue)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}`
  const main = async (name, extra, start) => {
    const filename = path.join(directory, `${name}.json`)
    if (start) await saveRegistry(filename, start)
    const result = await execute("sh", [setup, "--registry", filename, "--opencode", executable, "--bin-dir", path.join(directory, "bin"), "--no-shell", "--no-install", "--skip-probe", ...extra], directory)
    assert.equal(result.code, 0, result.errors)
    const registry = await loadRegistry(filename)
    const model = registry.providers[registry.main.split("/")[0]].models[registry.main.split("/")[1]]
    return [model.context, model.output, model.outputMode, model.catalog?.top_provider.max_completion_tokens]
  }
  assert.deepEqual(await main("new", ["--main-url", url, "--main-kind", "openrouter", "--main-model", "qwen/qwen4-35b-a3b"]), [1048576, 65536, "manual", 65536])
  assert.deepEqual(await main("unlisted", ["--main-url", url, "--main-kind", "openrouter", "--main-model", "vendor/unlisted"]), [32768, 8192, "manual", undefined])
  assert.deepEqual(await main("offline", ["--main-url", "http://127.0.0.1:9", "--main-kind", "openrouter", "--main-model", "qwen/qwen4-35b-a3b"]), [32768, 8192, "manual", undefined])
  const local = structuredClone(example)
  local.providers.lan.models.glm.id = "mistralai/mistral-medium-3-5"
  assert.deepEqual(await main("switched", ["--main-kind", "openrouter", "--main-url", url], { ...local, providers: { ...local.providers, lan: { ...local.providers.lan, contextSource: undefined } } }), [262144, 131072, "manual", 209715])
})

test("setup updates the selected main endpoint and shared slot IDs without resetting agent settings", async (t) => {
  const directory = await temporary(t)
  const executable = path.join(directory, "opencode")
  await writeFile(executable, `#!/bin/sh\necho ${RUNTIME.version}\n`, { mode: 0o755 })
  const filename = path.join(directory, "workflow.json")
  const original = structuredClone(example)
  original.providers.coordinator = structuredClone(original.providers.lan)
  original.providers.coordinator.models = { main: { ...original.providers.lan.models.glm, id: "old-glm", context: 524288, contextMode: "manual" } }
  original.main = "coordinator/main"
  const slotted = configureSlots(original, "code-review", {})
  slotted.providers.coordinator.models.independent = { id: "other-model", tools: true }
  await saveRegistry(filename, slotted)
  const args = [setup, "--registry", filename, "--opencode", executable, "--bin-dir", path.join(directory, "bin"), "--no-shell", "--no-install", "--skip-probe"]
  const changed = await execute("sh", [...args, "--main-url", "http://localhost:8080", "--main-model", "new-glm"], directory)
  assert.equal(changed.code, 0, changed.errors)
  const updated = await loadRegistry(filename)
  assert.equal(updated.main, "coordinator/main")
  assert.equal(updated.providers.coordinator.baseURL, "http://localhost:8080/v1")
  assert.equal(updated.providers.coordinator.models.main.id, "new-glm")
  assert.equal(updated.providers.coordinator.models["code-review-slot-1"].id, "new-glm")
  assert.equal(updated.providers.coordinator.models.main.slot, 0)
  assert.equal(updated.providers.coordinator.models["code-review-slot-1"].slot, 1)
  assert.equal(updated.providers.coordinator.models["code-review-slot-1"].context, 524288)
  assert.deepEqual(updated.specialists, slotted.specialists)
  assert.deepEqual(updated.compaction, slotted.compaction)
  assert.deepEqual(updated.providers.lan, slotted.providers.lan)
  assert.deepEqual(updated.providers.coordinator.models.independent, slotted.providers.coordinator.models.independent)
  assert.equal((await stat(filename)).mode & 0o777, 0o600)
  const saved = await readFile(filename, "utf8")
  for (const invalid of [
    ["--main-url", "http://user:secret@host/v1"], ["--main-context", "0"],
    ["--main-kind", "invalid"], ["--main-kind", "ollama"],
  ]) {
    assert.equal((await execute("sh", [...args, ...invalid], directory)).code, 1)
    assert.equal(await readFile(filename, "utf8"), saved)
  }
  const urlOnly = await execute("sh", [...args, "--main-url", "http://other-host:8080/v1"], directory)
  assert.equal(urlOnly.code, 0, urlOnly.errors)
  assert.match(urlOnly.output, /discover coordinator --select-main/)
  assert.equal((await loadRegistry(filename)).providers.coordinator.models.main.id, "new-glm")
})

test("upstream selection follows matching slot aliases while retaining independent models and context limits", () => {
  const original = structuredClone(example)
  original.providers.lan.models.glm.id = "old-glm"
  const registry = configureSlots(original, "code-review", {})
  registry.providers.lan.models.other = { id: "other", slot: 1, tools: true }
  registry.providers.lan.models.unpinned = { id: "old-glm", tools: true }
  setMainModelID(registry, "discovered-glm")
  assert.equal(registry.providers.lan.models.glm.id, "discovered-glm")
  assert.equal(registry.providers.lan.models["code-review-slot-1"].id, "discovered-glm")
  assert.equal(registry.providers.lan.models["code-review-slot-1"].context, original.providers.lan.models.glm.context)
  assert.equal(registry.providers.lan.models.other.id, "other")
  assert.equal(registry.providers.lan.models.unpinned.id, "old-glm")
})

test("setup resumes discovery for an existing unresolved registry, retains it after a connection failure, and still finishes with the next steps", async (t) => {
  const directory = await temporary(t)
  const executable = path.join(directory, "opencode")
  await writeFile(executable, `#!/bin/sh\necho ${RUNTIME.version}\n`, { mode: 0o755 })
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, structuredClone(example))
  const args = [setup, "--registry", filename, "--opencode", executable, "--bin-dir", path.join(directory, "bin"), "--no-shell", "--no-install", "--main-url", "http://127.0.0.1:1/v1"]
  for (const attempt of [1, 2]) {
    const result = await execute("sh", args, directory)
    assert.equal(result.code, 0, `attempt ${attempt}: ${result.errors}`)
    assert.match(result.output, /Discovering the main model at http:\/\/127\.0\.0\.1:1\/v1/)
    assert.doesNotMatch(result.errors, /Registry already exists/)
    assert.match(result.errors, /Cannot reach/)
    assert.match(result.output, /Main model discovery did not finish \(above\)\. Check http:\/\/127\.0\.0\.1:1\/v1\/models: nurelcode in a terminal then sets the main model up, or re-run setup with --main-url URL, adding --main-model MODEL_ID when the server lists several\.\n/)
    assert.match(result.output, /NurelCode is ready: /)
    const saved = await loadRegistry(filename)
    assert.equal(saved.providers.lan.baseURL, "http://127.0.0.1:1/v1")
    assert.equal(saved.providers.lan.models.glm.id, null)
  }
})

test("setup applies its main settings to the registry as saved after its slow runtime check", async (t) => {
  const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`
  const directory = await temporary(t)
  const entered = path.join(directory, "entered")
  const release = path.join(directory, "release")
  const executable = path.join(directory, "opencode")
  // The version check stands in for setup's long install and runtime steps.
  await writeFile(executable, `#!/bin/sh\nif [ "$1" = "--version" ]; then touch ${quote(entered)}; while [ ! -f ${quote(release)} ]; do sleep 0.05; done; fi\necho ${RUNTIME.version}\n`, { mode: 0o755 })
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, structuredClone(example))
  const pending = execute("sh", [setup, "--registry", filename, "--opencode", executable, "--bin-dir", path.join(directory, "bin"), "--no-shell", "--no-install", "--skip-probe", "--main-url", "http://localhost:8080", "--main-model", "new-glm"], directory)
  // Bounded: fail with setup's own output if it exits or never reaches the held check.
  const deadline = Date.now() + 10000
  const exited = { result: undefined }
  pending.then((result) => { exited.result = result })
  while (!await access(entered).then(() => true, () => false)) {
    if (exited.result) throw new Error(`setup exited before its runtime check: ${exited.result.code} ${exited.result.errors}`)
    if (Date.now() > deadline) throw new Error("setup did not reach its runtime check within 10000 ms")
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  await updateRegistry(filename, (current) => { current.providers.ollama.timeoutMs = 12345; return current }, { machine: true })
  await writeFile(release, "")
  const result = await pending
  assert.equal(result.code, 0, result.errors)
  const saved = await loadRegistry(filename)
  assert.equal(saved.providers.lan.baseURL, "http://localhost:8080/v1")
  assert.equal(saved.providers.lan.models.glm.id, "new-glm")
  assert.equal(saved.providers.ollama.timeoutMs, 12345, "a change saved during setup is kept")
})

const pattern = (text) => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))

test("the installer stops at an old Node.js when it cannot ask, and says how to continue", async (t) => {
  const directory = await temporary(t)
  const bin = path.join(directory, "bin")
  await mkdir(bin)
  await writeFile(path.join(bin, "node"), "#!/bin/sh\nif [ \"$1\" = \"-v\" ]; then echo v18.19.0; exit 0; fi\necho 18\n", { mode: 0o755 })
  const result = await execute("sh", [installer, "--skip-probe"], directory, { PATH: `${bin}:/usr/bin:/bin`, HOME: directory })
  assert.equal(result.code, 1)
  assert.match(result.output, /needs Node\.js 22 or newer \(found: v18\.19\.0\)/)
  assert.match(result.output, /\.\/install --yes/)
  assert.doesNotMatch(result.output + result.errors, /Installing nvm/)
})

test("the installer runs setup with a ready Node.js; the shortcut lands in a folder already on PATH and runs without node on PATH", async (t) => {
  const directory = await temporary(t)
  const home = path.join(directory, "home")
  const local = path.join(home, ".local", "bin")
  await mkdir(local, { recursive: true })
  const fake = path.join(directory, "runtime")
  await writeFile(fake, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${RUNTIME.version}; exit 0; fi\nexit 0\n`, { mode: 0o755 })
  const registry = path.join(directory, "registry.json")
  const env = { PATH: `${local}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, SHELL: "/bin/bash" }
  const result = await execute("sh", [installer, "--registry", registry, "--runtime", fake, "--no-install", "--skip-probe"], directory, env)
  assert.equal(result.code, 0, result.errors)
  assert.match(result.output, /^NurelCode installer/)
  assert.match(result.output, /Node\.js v\d+\.\d+\.\d+: /)
  const shortcut = path.join(local, "nurelcode")
  assert.match(result.output, pattern(`NurelCode is ready: ${shortcut}`))
  assert.doesNotMatch(result.output, /export PATH=/, "a folder already on PATH needs no PATH change")
  await assert.rejects(access(path.join(home, ".bashrc")), "no startup file is edited")
  assert.ok(!/opencode/i.test(result.output), `installer output names no OpenCode:\n${result.output}`)
  const launcher = await readFile(shortcut, "utf8")
  assert.match(launcher, pattern(`node='${process.execPath}'`))
  assert.match(launcher, pattern(`export NURELCODE_RUNTIME='${fake}'`))
  const help = await execute(shortcut, ["help"], directory, { PATH: "/usr/bin:/bin", HOME: home })
  assert.equal(help.code, 0, help.errors)
  assert.match(help.output, /agent add NAME --url URL/)
})

test("Fish discovers the launcher from a fresh shell, with no duplicate paths or config edits", async (t) => {
  const fish = process.env.NURELCODE_TEST_FISH || await locate("fish")
  if (!fish) return t.skip("Fish is not installed")
  const home = await temporary(t)
  const bin = path.join(home, "launch 'this' $tool")
  const fake = path.join(home, "runtime")
  await writeFile(fake, `#!/bin/sh\necho ${RUNTIME.version}\n`, { mode: 0o755 })
  const env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, SHELL: fish, XDG_CONFIG_HOME: path.join(home, "config") }
  const config = path.join(env.XDG_CONFIG_HOME, "fish", "config.fish")
  await mkdir(path.dirname(config), { recursive: true })
  await writeFile(config, "# existing Fish settings\n")
  const setupFish = (...args) => execute("sh", [setup, "--registry", path.join(home, "registry.json"), "--runtime", fake, "--bin-dir", bin, "--short", "no", "--no-install", "--skip-probe", ...args], home, env)
  assert.equal((await setupFish("--no-shell")).code, 0)
  assert.notEqual((await execute(fish, ["-c", "command -s nurelcode"], home, env)).code, 0)
  for (let i = 0; i < 2; i++) {
    const result = await setupFish()
    assert.equal(result.code, 0, result.errors)
    assert.match(result.output, /Verified nurelcode in a new Fish shell/)
  }
  const launched = await execute(fish, ["-c", 'command -s nurelcode; count (string match -e -- "$argv[1]" $PATH); nurelcode help testing >/dev/null', bin], home, env)
  assert.equal(launched.code, 0, launched.errors)
  assert.equal(launched.output.trim(), `${bin}/nurelcode\n1`)
  assert.equal(await readFile(config, "utf8"), "# existing Fish settings\n")
  const failed = await execute("sh", [setup, "--registry", path.join(home, "registry.json"), "--runtime", fake, "--bin-dir", bin, "--short", "no", "--no-install", "--skip-probe"], home, { ...env, SHELL: path.join(home, "missing", "fish") })
  assert.match(failed.output, /Could not verify the Fish PATH[\s\S]*fish_add_path/)
  assert.doesNotMatch(failed.output, /NurelCode is ready/)
})

test("Bash uses the existing login file and interactive rc without adding PATH twice", async (t) => {
  const home = await temporary(t)
  const fake = path.join(home, "runtime")
  await writeFile(fake, `#!/bin/sh\necho ${RUNTIME.version}\n`, { mode: 0o755 })
  await writeFile(path.join(home, ".bash_login"), '. "$HOME/.bashrc"\n')
  const env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, SHELL: "/bin/bash" }
  const result = await execute("sh", [setup, "--registry", path.join(home, "registry.json"), "--runtime", fake, "--no-install", "--skip-probe"], home, env)
  assert.equal(result.code, 0, result.errors)
  await assert.rejects(access(path.join(home, ".bash_profile")))
  const check = await execute("/bin/bash", ["-c", '. "$HOME/.bash_login"; command -v nurelcode; echo "$PATH"'], home, env)
  assert.equal(check.output.trim(), `${home}/.local/bin/nurelcode\n${home}/.local/bin:${env.PATH}`)
})

test("setup puts the PATH entry where a new terminal's shell reads it: bash's login file on macOS, zsh's in ZDOTDIR", async (t) => {
  const directory = await temporary(t)
  const fake = path.join(directory, "runtime")
  await writeFile(fake, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${RUNTIME.version}; exit 0; fi\nexit 0\n`, { mode: 0o755 })
  const shells = [["/bin/bash", {}, process.platform === "darwin" ? ".bash_profile" : ".bashrc"], ["/bin/zsh", { ZDOTDIR: path.join(directory, "zdot") }, path.join("..", "zdot", ".zshrc")], ["/bin/zsh", {}, ".zshrc"]]
  for (const [shell, extra, file] of shells) {
    const home = await mkdtemp(path.join(directory, "home-"))
    const env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, SHELL: shell, ...extra }
    const result = await execute("sh", [setup, "--registry", path.join(home, "registry.json"), "--runtime", fake, "--no-install", "--skip-probe", "--bin-dir", path.join(home, "bin")], directory, env)
    assert.equal(result.code, 0, result.errors)
    assert.match(await readFile(path.join(home, file), "utf8"), /# >>> nurelcode PATH >>>/, `${shell} ${file}`)
  }
})

test("setup never picks up a different runtime from PATH: it installs the private one or uses the one named", async (t) => {
  const directory = await temporary(t)
  // This case needs a fresh checkout, even when the checkout running the suite has its runtime.
  const fresh = path.join(directory, "fresh")
  await mkdir(path.join(fresh, "packages/workflow"), { recursive: true })
  await Promise.all([
    cp(setup, path.join(fresh, "setup.sh")),
    cp(new URL("../../../package.json", import.meta.url), path.join(fresh, "package.json")),
    cp(new URL("../package.json", import.meta.url), path.join(fresh, "packages/workflow/package.json")),
    cp(new URL("../registry.example.json", import.meta.url), path.join(fresh, "packages/workflow/registry.example.json")),
    cp(new URL("../src", import.meta.url), path.join(fresh, "packages/workflow/src"), { recursive: true }),
  ])
  await assert.rejects(access(path.join(fresh, ".nurel/runtime")), { code: "ENOENT" })
  const bin = path.join(directory, "bin")
  await mkdir(bin)
  await writeFile(path.join(bin, "opencode"), "#!/bin/sh\necho 1.19.0\n", { mode: 0o755 })
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` }
  delete env.NURELCODE_RUNTIME
  delete env.NURELCODE_OPENCODE
  const result = await execute("sh", [path.join(fresh, "setup.sh"), "--registry", path.join(directory, "registry.json"), "--no-install", "--skip-probe", "--no-shell", "--bin-dir", path.join(directory, "shortcut")], directory, env)
  assert.equal(result.code, 1)
  assert.match(result.errors, /private runtime is not installed/)
  // A runtime install that fails (npm offline) keeps what setup was told: run again, it starts from it.
  await writeFile(path.join(bin, "npm"), "#!/bin/sh\necho 'npm error code ENOTFOUND' >&2\nexit 1\n", { mode: 0o755 })
  const registry = path.join(directory, "answered.json")
  const failed = await execute("sh", [path.join(fresh, "setup.sh"), "--registry", registry, "--skip-probe", "--no-shell", "--bin-dir", path.join(directory, "shortcut"),
    "--main-url", "http://host:11434", "--main-kind", "ollama", "--main-model", "main-qwen"], directory, env)
  assert.equal(failed.code, 1)
  assert.match(failed.errors, /runtime could not be installed/)
  assert.equal((await loadRegistry(registry)).providers.ollama.models.main.id, "main-qwen")
})

test("doctor checks the runtime a session would start, not whatever opencode is on PATH", async (t) => {
  const { runtimeExecutable } = await import("../src/runtime.js")
  assert.equal(runtimeExecutable("/explicit", { NURELCODE_RUNTIME: "/env" }), "/explicit")
  assert.equal(runtimeExecutable(undefined, { NURELCODE_RUNTIME: "/env", NURELCODE_OPENCODE: "/old" }), "/env")
  assert.equal(runtimeExecutable(undefined, { NURELCODE_OPENCODE: "/old" }), "/old", "launchers written before the rename keep working")
  const directory = await temporary(t)
  const fake = path.join(directory, "runtime")
  await writeFile(fake, `#!/bin/sh\necho ${RUNTIME.version}\n`, { mode: 0o755 })
  const filename = path.join(directory, "registry.json")
  const registry = structuredClone(example)
  registry.providers.lan.baseURL = "http://127.0.0.1:1/v1"
  registry.providers.lan.models.glm.id = "glm"
  await saveRegistry(filename, registry)
  const env = { ...process.env, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, NURELCODE_RUNTIME: fake }
  delete env.NURELCODE_OPENCODE
  const doctor = await execute(process.execPath, [cli, "--registry", filename, "doctor"], directory, env)
  assert.doesNotMatch(doctor.output + doctor.errors, /Cannot read|not the tested/)
  // Its health goes beside the JSON results: program starts timed now; this folder has no team.
  assert.match(doctor.errors, /^Health\n  Program starts: NurelCode's git \d+(?:\.\d)? m?s,.*Node\.js \d+(?:\.\d)? m?s.*\n/m)
  assert.doesNotMatch(doctor.errors, /Gate median/)
  // And whose name NurelCode's commits carry (test/git-identity.test.js has both answers).
  assert.match(doctor.errors, /^Git identity: .*stay local until you push/m)
  assert.ok(Array.isArray(JSON.parse(doctor.output)), "standard output stays the JSON results")
})

// A machine without Node.js 22 whose curl serves `served` (exiting `exit`) for nvm's installer: a
// stand-in for nvm's installer writes an nvm whose install links this machine's Node.
async function nvmMachine(t, { served, exit = 0 } = {}) {
  const directory = await temporary(t)
  const home = path.join(directory, "home")
  const bin = path.join(directory, "bin")
  await mkdir(home)
  await mkdir(bin)
  await writeFile(path.join(bin, "node"), "#!/bin/sh\nif [ \"$1\" = \"-v\" ]; then echo v18.19.0; exit 0; fi\necho 18\n", { mode: 0o755 })
  const nvm = `mkdir -p "$HOME/.nvm"\ncat > "$HOME/.nvm/nvm.sh" <<'NVM'\nnvm() {\n  case "$1" in\n    install) mkdir -p "$NVM_DIR/current" && ln -sf '${process.execPath}' "$NVM_DIR/current/node" && echo "installed node $2" ;;\n    use) [ -x "$NVM_DIR/current/node" ] || return 3; PATH="$NVM_DIR/current:$PATH"; export PATH ;;\n  esac\n}\nNVM\ntouch "$HOME/nvm-installer-ran"\n`
  await writeFile(path.join(bin, "curl"), `#!/bin/sh\necho "$@" >> "${path.join(directory, "fetched")}"\ncat <<'SCRIPT'\n${served ?? nvm}SCRIPT\nexit ${exit}\n`, { mode: 0o755 })
  const fake = path.join(directory, "runtime")
  await writeFile(fake, `#!/bin/sh\necho ${RUNTIME.version}\n`, { mode: 0o755 })
  // The stand-in's own checksum stands for the pinned one of nvm's real installer.
  const { createHash } = await import("node:crypto")
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home, SHELL: "/bin/bash", NURELCODE_NVM_SHA256: createHash("sha256").update(`${nvm}`).digest("hex") }
  const run = () => execute("sh", [installer, "--yes", "--registry", path.join(directory, "registry.json"), "--runtime", fake, "--no-install", "--skip-probe", "--no-shell", "--bin-dir", path.join(directory, "shortcut")], directory, env)
  return { directory, home, run }
}

test("the installer pins nvm's installer by version and checksum, and fetches it over HTTPS only", async () => {
  const text = await readFile(installer, "utf8")
  assert.match(text, /^nvm_version=\$\{NURELCODE_NVM_VERSION:-v0\.40\.3\}$/m)
  assert.match(text, /^nvm_sha256=\$\{NURELCODE_NVM_SHA256:-[0-9a-f]{64}\}$/m)
  assert.match(text, /curl --proto '=https' --tlsv1\.2 -fsSL "\$1"/)
  assert.doesNotMatch(text, /\| *(?:ba)?sh\b/, "nothing downloaded is piped into a shell")
  const syntax = await execute("sh", ["-n", installer], path.dirname(installer))
  assert.equal(syntax.code, 0, syntax.errors)
})

test("an nvm installer that does not match its checksum, or that cannot be downloaded, is never run and says why", async (t) => {
  const tampered = await nvmMachine(t, { served: `touch "$HOME/nvm-installer-ran"\n` })
  const refused = await tampered.run()
  assert.notEqual(refused.code, 0)
  assert.match(refused.errors, /nvm's installer .* does not match its pinned SHA-256 checksum; it was not run\./)
  assert.equal(existsSync(path.join(tampered.home, "nvm-installer-ran")), false)
  const offline = await nvmMachine(t, { served: "", exit: 6 })
  const failed = await offline.run()
  assert.notEqual(failed.code, 0)
  assert.match(failed.errors, /Could not download nvm's installer from https:\/\/raw\.githubusercontent\.com\/nvm-sh\/nvm\/v0\.40\.3\/install\.sh/)
  assert.doesNotMatch(failed.errors, /open a new terminal/, "a failed download is not reported as nvm failing to load")
})

test("with --yes the installer installs nvm and Node.js 22 itself, then finishes setup", async (t) => {
  const { directory, run } = await nvmMachine(t)
  const result = await run()
  assert.equal(result.code, 0, result.output + result.errors)
  assert.match(await readFile(path.join(directory, "fetched"), "utf8"), /--proto =https --tlsv1\.2 -fsSL https:\/\/raw\.githubusercontent\.com\/nvm-sh\/nvm\/v\d+\.\d+\.\d+\/install\.sh/)
  assert.match(result.output, /Installing nvm v[\d.]+…[\s\S]*installed node 22[\s\S]*Node\.js v\d+/)
  assert.match(result.output, /NurelCode is ready/)
  assert.match(await readFile(path.join(directory, "shortcut", "nurelcode"), "utf8"), pattern(`node='${process.execPath}'`), "the launcher keeps the Node nvm installed (Node reports its real path)")
})

test("nurelcode version, --version and -v show the release version and the runtime a launch runs, with the pin when it differs", async (t) => {
  const directory = await temporary(t)
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  const root = JSON.parse(await readFile(new URL("../../../package.json", import.meta.url), "utf8"))
  assert.equal(manifest.version, root.version, "the package and the repository carry the same release version")
  const shortcut = fileURLToPath(new URL("../../../bin/nurelcode", import.meta.url))
  const runtime = path.join(directory, "runtime")
  const show = (args, executable = runtime) => execute(shortcut, [...args, "--registry", path.join(directory, "missing.json"), "--runtime", executable], directory, {
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: directory, XDG_CONFIG_HOME: directory, XDG_DATA_HOME: directory,
    XDG_CACHE_HOME: directory, XDG_STATE_HOME: directory, TMPDIR: directory, NURELCODE_KEY_STORE: "file", SHELL: "/bin/sh", ENV: "/dev/null",
  })
  await writeFile(runtime, `#!/bin/sh\necho ${RUNTIME.version}\n`, { mode: 0o755 })
  for (const args of [["version"], ["--version"], ["-v"]]) {
    const result = await show(args)
    assert.equal(result.code, 0, result.errors)
    assert.equal(result.output, `NurelCode ${manifest.version} (runtime ${RUNTIME.version})\n`)
  }
  await writeFile(runtime, "#!/bin/sh\necho 1.4.3\n", { mode: 0o755 })
  assert.equal((await show(["--version"])).output, `NurelCode ${manifest.version} (runtime 1.4.3; pinned ${RUNTIME.version})\n`)
  assert.equal((await show(["--version"], path.join(directory, "missing"))).output, `NurelCode ${manifest.version} (runtime unknown; pinned ${RUNTIME.version})\n`)
  await assert.rejects(stat(path.join(directory, "missing.json")), { code: "ENOENT" })
})

test("./install --help shows the installer's and setup's options before Node.js is ready, without installing anything", async (t) => {
  const directory = await temporary(t)
  const bin = path.join(directory, "bin")
  await mkdir(bin)
  await writeFile(path.join(bin, "node"), "#!/bin/sh\nif [ \"$1\" = \"-v\" ]; then echo v18.19.0; exit 0; fi\necho 18\n", { mode: 0o755 })
  const old = await execute("sh", [installer, "--help"], directory, { PATH: `${bin}:/usr/bin:/bin`, HOME: directory })
  assert.equal(old.code, 0, old.errors)
  assert.match(old.output, /^Usage: \.\/install \[--yes\] \[SETUP OPTIONS\]/)
  assert.match(old.output, /Setup options are listed by \.\/setup\.sh --help once Node\.js 22\+ is installed/)
  assert.doesNotMatch(old.output, /needs Node\.js|Installing/)
  const ready = await execute("sh", [installer, "-h"], directory, { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: directory })
  assert.equal(ready.code, 0, ready.errors)
  assert.match(ready.output, /--yes, -y[\s\S]*NurelCode setup[\s\S]*--runtime PATH/)
})

test("an explicit NURELCODE_OPENCODE from before the rename still overrides the launcher's runtime", async (t) => {
  const directory = await temporary(t)
  const runtime = (name) => writeFile(path.join(directory, name), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${RUNTIME.version}; exit 0; fi\necho ${name}\n`, { mode: 0o755 })
  await runtime("default")
  await runtime("override")
  const env = { ...process.env }
  delete env.NURELCODE_RUNTIME
  delete env.NURELCODE_OPENCODE
  delete env.NURELCODE_REGISTRY
  const setupResult = await execute("sh", [setup, "--registry", path.join(directory, "registry.json"), "--runtime", path.join(directory, "default"), "--no-install", "--skip-probe", "--no-shell", "--bin-dir", path.join(directory, "bin"), "--main-url", "http://127.0.0.1:9/v1", "--main-model", "glm"], directory, env)
  assert.equal(setupResult.code, 0, setupResult.errors)
  const shortcut = path.join(directory, "bin", "nurelcode")
  const launch = (extra) => execute(shortcut, ["run", "--skip-checks", "--no-status"], directory, { ...env, ...extra })
  const plain = await launch({})
  assert.equal(plain.output.trim(), "default", plain.errors)
  assert.equal((await launch({ NURELCODE_OPENCODE: path.join(directory, "override") })).output.trim(), "override")
  assert.equal((await launch({ NURELCODE_RUNTIME: path.join(directory, "override") })).output.trim(), "override")
})

test("the shell the installer offers finds nurelcode even when that shell reads no startup file", { skip: !existsSync("/usr/bin/python3") && "python3 is needed to drive a terminal" }, async (t) => {
  const directory = await temporary(t)
  const home = path.join(directory, "home")
  await mkdir(home)
  const fake = path.join(directory, "runtime")
  await writeFile(fake, `#!/bin/sh\necho ${RUNTIME.version}\n`, { mode: 0o755 })
  const shortcutDirectory = path.join(directory, "commands")
  // A terminal: answer the offer, then ask the new sh for the command and leave.
  const driver = `
import os, pty, select, signal, sys, time
pid, fd = pty.fork()
if pid == 0:
    os.execvpe("sh", ["sh"] + sys.argv[1:], os.environ)
out, declined, answered, asked, status = b"", False, False, False, None
deadline = time.time() + 90
try:
    while time.time() < deadline:
        ready, _, _ = select.select([fd], [], [], 0.2)
        if ready:
            try:
                chunk = os.read(fd, 4096)
            except OSError:
                chunk = b""
            if not chunk:
                break
            out += chunk
        if not declined and b"Add a short command for NurelCode?" in out:
            os.write(fd, b"no\\n"); declined = True
        if not answered and b"nurelcode ready?" in out:
            os.write(fd, b"y\\n"); answered, since = True, time.time()
        if answered and not asked and time.time() - since > 1:
            os.write(fd, b"command -v nurelcode; exit\\n"); asked = True
finally:
    # Reap only this driver's own child, stopping it if it outlived the deadline.
    end = time.time() + 5
    while status is None and time.time() < end:
        done, code = os.waitpid(pid, os.WNOHANG)
        if done:
            status = code
        else:
            time.sleep(0.1)
    if status is None:
        os.kill(pid, signal.SIGKILL)
        status = os.waitpid(pid, 0)[1]
sys.stdout.write(out.decode(errors="replace"))
sys.stdout.write("\\nCHILD-EXIT %d\\n" % os.waitstatus_to_exitcode(status))
`
  const result = await execute("/usr/bin/python3", ["-I", "-c", driver, installer, "--registry", path.join(directory, "registry.json"), "--runtime", fake, "--no-install", "--skip-probe", "--no-shell", "--bin-dir", shortcutDirectory], directory,
    { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, SHELL: "/bin/sh", ENV: "", TERM: "dumb" })
  assert.equal(result.code, 0, result.errors)
  assert.match(result.output, /Add a short command for NurelCode\? \[ncode\]/)
  assert.match(result.output, /Open a new shell here with nurelcode ready\? \[Y\/n\]/)
  assert.match(result.output, pattern(path.join(shortcutDirectory, "nurelcode")), result.output)
  assert.match(result.output, new RegExp(`command -v nurelcode[^\\n]*\\r?\\n[^\\n]*${path.join(shortcutDirectory, "nurelcode").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), "the new shell resolves the command")
  assert.match(result.output, /\nCHILD-EXIT 0\n$/, "the driven installer and its shell exited cleanly and were reaped")
})

// A home, a PATH holding a stand-in nc (netcat on macOS) first, and setup's arguments for a fast
// setup without model servers into a bin folder of its own.
async function shortSetup(t) {
  const directory = await temporary(t)
  const stubs = path.join(directory, "stubs")
  await mkdir(stubs)
  await mkdir(path.join(directory, "home"))
  await writeFile(path.join(stubs, "nc"), "#!/bin/sh\necho netcat\n", { mode: 0o755 })
  const runtime = path.join(directory, "runtime")
  await writeFile(runtime, `#!/bin/sh\necho ${RUNTIME.version}\n`, { mode: 0o755 })
  const bin = path.join(directory, "bin")
  const args = ["--registry", path.join(directory, "registry.json"), "--runtime", runtime, "--no-install", "--skip-probe", "--no-shell", "--bin-dir", bin]
  const env = { PATH: [stubs, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter), HOME: path.join(directory, "home"), SHELL: "/bin/sh", TERM: "dumb" }
  return { directory, stubs, bin, args, env }
}

test("without a terminal setup adds a short command only with --short, refuses one taken on PATH, and keeps the one chosen", async (t) => {
  const box = await shortSetup(t)
  const taken = await execute("sh", [setup, ...box.args, "--short", "nc"], box.directory, box.env)
  assert.equal(taken.code, 1)
  assert.equal(taken.errors, `--short nc: nc is already ${path.join(box.stubs, "nc")} on this machine. Try ncode, which is free.\n`)
  assert.equal(existsSync(box.bin), false, "a refused name stops setup before it writes anything")
  const added = await execute("sh", [setup, ...box.args, "--short", "ncode"], box.directory, box.env)
  assert.equal(added.code, 0, added.errors)
  assert.match(added.output, pattern(`NurelCode is ready: ${path.join(box.bin, "nurelcode")}, and as ncode (${path.join(box.bin, "ncode")})`))
  assert.deepEqual((await readdir(box.bin)).sort(), ["ncode", "nurelcode"])
  const ran = await execute(path.join(box.bin, "ncode"), ["version"], box.directory, box.env)
  assert.equal(ran.code, 0, ran.errors)
  assert.match(ran.output, /^NurelCode \d+\.\d+\.\d+/)
  // Re-running remembers it.
  const again = await execute("sh", [setup, ...box.args], box.directory, box.env)
  assert.equal(again.code, 0, again.errors)
  assert.match(again.output, /, and as ncode \(/)
  assert.deepEqual((await readdir(box.bin)).sort(), ["ncode", "nurelcode"])
  const declined = await execute("sh", [setup, ...box.args, "--short", "no"], box.directory, box.env)
  assert.equal(declined.code, 0, declined.errors)
  assert.deepEqual(await readdir(box.bin), ["nurelcode"])
  assert.match(await readFile(path.join(box.bin, "nurelcode"), "utf8"), /\n# nurelcode short command: -\n/)
})

test("in a terminal setup asks once for a short command: a taken name is refused with a free one, Enter takes ncode, and re-running does not ask", { skip: !existsSync("/usr/bin/python3") && "python3 is needed to drive a terminal" }, async (t) => {
  const box = await shortSetup(t)
  // Answers each prompt once it shows, in order; a prompt shown again takes the next answer.
  const driver = `
import json, os, pty, select, signal, sys, time
answers = json.loads(sys.argv[1])
pid, fd = pty.fork()
if pid == 0:
    os.execvp("sh", ["sh"] + sys.argv[2:])
out, step, deadline = b"", 0, time.time() + 60
while time.time() < deadline:
    if select.select([fd], [], [], 0.1)[0]:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            chunk = b""
        if not chunk:
            break
        out += chunk
    if step < len(answers) and out.count(answers[step][0].encode()) > sum(1 for prompt, _ in answers[:step] if prompt == answers[step][0]):
        time.sleep(0.05)
        os.write(fd, (answers[step][1] + "\\n").encode())
        step += 1
if time.time() >= deadline:
    os.kill(pid, signal.SIGKILL)
status = os.waitpid(pid, 0)[1]
sys.stdout.write(out.decode(errors="replace").replace("\\r\\n", "\\n"))
sys.stdout.write("\\nCHILD-EXIT %d\\n" % os.waitstatus_to_exitcode(status))
`
  const prompt = "Add a short command for NurelCode? [ncode]"
  const first = await execute("/usr/bin/python3", ["-I", "-c", driver, JSON.stringify([[prompt, "nc"], [prompt, ""]]), setup, ...box.args], box.directory, box.env)
  assert.equal(first.code, 0, first.errors)
  assert.match(first.output, /\nCHILD-EXIT 0\n$/, first.output)
  // The terminal's echo of an answer ends in a carriage return of its own.
  assert.match(first.output.replaceAll("\r", ""), pattern(`${prompt} (another name, or "no"): nc\nnc is already ${path.join(box.stubs, "nc")} on this machine. Try ncode, which is free.\n${prompt}`))
  assert.match(first.output, pattern(`NurelCode is ready: ${path.join(box.bin, "nurelcode")}, and as ncode (${path.join(box.bin, "ncode")})`))
  assert.deepEqual((await readdir(box.bin)).sort(), ["ncode", "nurelcode"])
  const second = await execute("/usr/bin/python3", ["-I", "-c", driver, "[]", setup, ...box.args], box.directory, box.env)
  assert.equal(second.code, 0, second.errors)
  assert.match(second.output, /\nCHILD-EXIT 0\n$/, second.output)
  assert.doesNotMatch(second.output, /Add a short command/)
  assert.match(second.output, /, and as ncode \(/)
})
