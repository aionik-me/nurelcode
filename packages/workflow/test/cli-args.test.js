import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"
import { RUNTIME } from "../src/engine/index.js"
import { saveRegistry, validateRegistry } from "../src/registry.js"
import { addEndpoint } from "../src/endpoint-setup.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
const entry = fileURLToPath(new URL("../src/entry.js", import.meta.url))

// A registry whose main server refuses at once (nothing listens on the discard port), with a chat
// agent on main's model, and a runtime that says it launched. Keys are read from a file in the test's
// own folders, never the Keychain.
async function setUp(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-cli-args-")))
  removeLast(t, directory)
  const data = structuredClone(example)
  data.providers = { lan: { ...data.providers.lan, baseURL: "http://127.0.0.1:9/v1", models: { glm: { ...data.providers.lan.models.glm, id: "glm", contextMode: "manual" } } } }
  data.specialists = { "code-review": { ...data.specialists["code-review"] }, chat: { kind: "agent", role: "primary", enabled: true, model: "lan/glm", description: "A chat agent", steps: 32 } }
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, validateRegistry(data))
  const runtime = path.join(directory, "runtime.cjs")
  await writeFile(runtime, `#!${process.execPath}\nif (process.argv.includes("--version")) { console.log(${JSON.stringify(RUNTIME.version)}); process.exit(0) }\nprocess.stdout.write("LAUNCHED " + JSON.stringify(process.argv.slice(2)) + "\\n")\n`, { mode: 0o700 })
  const run = (...args) => promisify(execFile)(process.execPath, [entry, ...args], { cwd: directory, timeout: 30000, env: {
    ...process.env, HOME: directory, XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"),
    XDG_CONFIG_HOME: path.join(directory, "config"), XDG_CACHE_HOME: path.join(directory, "cache"),
    NURELCODE_REGISTRY: filename, NURELCODE_RUNTIME: runtime, NURELCODE_KEY_STORE: "file",
  } })
    .then((result) => ({ code: 0, ...result }), (error) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }))
  return { directory, filename, runtime, run }
}

test("run, config, doctor and list refuse arguments they would drop, and say how to send a message headless", async (t) => {
  const { filename, run } = await setUp(t)
  const before = await readFile(filename, "utf8")
  const forgotten = await run("run", "fix the tests")
  assert.equal(forgotten.code, 1)
  assert.match(forgotten.stderr, /^run takes no arguments, not "fix the tests"\. To send one message headless: nurelcode run -- run MESSAGE/)
  assert.doesNotMatch(forgotten.stdout, /LAUNCHED/, "nothing launched")
  for (const command of ["config", "doctor", "list", "agents"]) {
    const refused = await run(command, "extra")
    assert.equal(refused.code, 1, command)
    assert.match(refused.stderr, new RegExp(`^${command} takes no arguments, not "extra"\\. Use nurelcode ${command}( |\\n)`), command)
  }
  assert.equal(await readFile(filename, "utf8"), before)
})

test("a launch option without a command launches, as --workspace and --allow-all do", async (t) => {
  const { filename, runtime, run } = await setUp(t)
  for (const args of [["--agent", "chat", "--skip-checks"], ["--registry", filename], [`--registry=${filename}`], ["--skip-checks"], ["--no-status", "--skip-checks"], ["--runtime", runtime, "--skip-checks"]]) {
    const launched = await run(...args)
    assert.equal(launched.code, 0, `${args.join(" ")}: ${launched.stderr}`)
    assert.match(launched.stdout, /LAUNCHED/, args.join(" "))
  }
})

test("--registry and --workspace work anywhere on the command line, also for host and sessions", async (t) => {
  const { directory, filename, run } = await setUp(t)
  for (const args of [["--workspace", directory, "sessions", "sizes"], [`--workspace=${directory}`, "sessions", "sizes"], ["sessions", "sizes", "--registry", filename]]) {
    const result = await run(...args)
    assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`)
    assert.doesNotMatch(result.stderr, /Unknown command/)
  }
  for (const args of [[`--registry=${filename}`, "host", "status"], ["host", "status", "--workspace", directory], ["--registry", filename, "--workspace", directory, "host", "status"]]) {
    const result = await run(...args)
    assert.match(result.stdout, new RegExp(`No NurelCode host runs for ${directory.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), `${args.join(" ")}: ${result.stderr}`)
  }
})

test("activate, deactivate, discover and context refuse names that are not the registry's own, such as constructor", async (t) => {
  const { filename, run } = await setUp(t)
  const before = await readFile(filename, "utf8")
  for (const [args, message] of [[["deactivate", "constructor"], /^Unknown specialist: constructor/], [["activate", "toString", "--model", "lan/glm"], /^Unknown specialist: toString/],
    [["deactivate", "__proto__"], /^Unknown specialist: __proto__/], [["discover", "constructor"], /^Unknown provider: constructor/], [["discover", "__proto__"], /^Unknown provider: __proto__/],
    [["context", "hasOwnProperty"], /^Unknown provider: hasOwnProperty/], [["effort", "show", "constructor"], /^Unknown effort target: constructor/],
    [["generation", "show", "valueOf"], /^Unknown generation target: valueOf/], [["agent", "select", "constructor"], /constructor is not a native agent/],
    [["slots", "configure", "--agent", "constructor"], /--agent must name an existing native agent/], [["benchmark", "constructor"], /Specialist constructor is disabled or unknown/]]) {
    const refused = await run(...args)
    assert.equal(refused.code, 1, args.join(" "))
    assert.match(refused.stderr, message, args.join(" "))
  }
  assert.equal(await readFile(filename, "utf8"), before, "nothing was saved")
  // A server added under such a name gets a provider of its own; one no registry name can be is refused.
  const added = addEndpoint(validateRegistry(structuredClone(example)), { name: "constructor", provider: { kind: "openai-compatible", baseURL: "http://127.0.0.1:9/v1" }, models: [{ id: "served" }] })
  assert.deepEqual([Object.hasOwn(added.registry.providers, "constructor"), added.registry.providers.constructor.models.served.id], [true, "served"])
  assert.throws(() => addEndpoint(validateRegistry(structuredClone(example)), { name: "__proto__", provider: { kind: "openai-compatible", baseURL: "http://127.0.0.1:9/v1" }, models: [{ id: "served" }] }), /Invalid name: __proto__/)
})

test("run options on other commands, and --model on deactivate, are refused instead of ignored", async (t) => {
  const { filename, run } = await setUp(t)
  const before = await readFile(filename, "utf8")
  for (const [args, message] of [[["deactivate", "chat", "--model", "lan/glm"], /^--model applies to .*\bagent add, agent update\b.*\bactivate, not deactivate: deactivate takes no options of its own\.\n/],
    [["config", "--agent", "chat"], /^--agent applies to run, .*\brea enable, slots configure, not config: config takes --runtime, --allow-all\./], [["list", "--model", "lan/glm"], /^--model applies to/],
    [["list", "--agent", "chat"], /^--agent applies to/], [["list", "--save"], /^--save applies to context, not list/], [["list", "--probe"], /^--probe applies to run, doctor, not list/],
    [["list", "--runtime", "x"], /^--runtime applies to run, config, doctor, version, benchmark, not list/], [["agent", "select", "chat", "--model", "lan/glm"], /^--model applies to .*, not agent select: agent select takes --default\./],
    [["run", "--model", "lan/glm"], /^--model applies to .*: choose it with nurelcode model select PROVIDER\/ALIAS, or for one headless run pass it on: nurelcode run -- run --model PROVIDER\/ALIAS MESSAGE/]]) {
    const refused = await run(...args)
    assert.equal(refused.code, 1, args.join(" "))
    assert.match(refused.stderr, message, args.join(" "))
  }
  assert.equal(await readFile(filename, "utf8"), before, "nothing was saved")
  assert.match((await run("deactivate", "chat")).stdout, /^chat: disabled\./)
})

test("every command has help: godot is in the usage and has a topic, and theme names the variables that change the look", async (t) => {
  const { run } = await setUp(t)
  assert.match((await run("help")).stdout, /\n {2}godot test \[PATH\] +Check and test a Godot project/)
  const godot = await run("godot", "-h")
  assert.equal(godot.code, 0, godot.stderr)
  assert.match(godot.stdout, /^nurelcode godot\n\nUsage:\n {2}nurelcode godot test \[PATH\]/)
  const theme = (await run("theme", "-h")).stdout
  for (const variable of ["NURELCODE_THEME=THEME", "NURELCODE_GLYPHS=TIER", "NURELCODE_MOTION=off"]) assert.ok(theme.includes(variable), variable)
})

test("slots configure says the slots it saved: main's recorded slot and the first free one, not assumed defaults", async (t) => {
  const { filename, run } = await setUp(t)
  const first = await run("slots", "configure", "--agent", "code-review", "--slots", "3", "--main-slot", "2")
  assert.equal(first.code, 0, first.stderr)
  assert.match(first.stdout, /^Configured main slot 2 and code-review slot 0\./)
  assert.equal((await run("agent", "add", "helper", "--model", "lan/glm", "--description", "A second reviewer", "--disabled")).code, 0)
  const second = await run("slots", "configure", "--agent", "helper")
  assert.equal(second.code, 0, second.stderr)
  assert.match(second.stdout, /^Configured main slot 2 and helper slot 1\./)
  const saved = JSON.parse(await readFile(filename, "utf8"))
  assert.deepEqual([saved.providers.lan.models.glm.slot, saved.providers.lan.models[saved.specialists.helper.model.split("/")[1]].slot], [2, 1])
  assert.match((await run("slots", "configure", "-h")).stdout, /--main-slot ID     Main conversation slot \(default: the one recorded, else 0\)/)
})

test("agent update changes the prompt from a file and refuses the flags it does not apply, instead of reporting success", async (t) => {
  const { directory, filename, run } = await setUp(t)
  const before = await readFile(filename, "utf8")
  for (const [flags, message] of [[["--kind", "vision"], /^--kind applies to agent add, not agent update: agent update takes --model, .* An agent keeps its kind/], [["--disabled"], /^--disabled applies to agent add, not agent update: .* To turn an agent off: nurelcode deactivate NAME\./],
    [["--reasoning"], /^agent update does not apply --reasoning: it applies with --url/], [["--context", "999"], /^agent update does not apply --context: it applies with --url or --model-id/],
    [["--provider-kind", "ollama"], /^agent update does not apply --provider-kind: it applies with --url/]]) {
    const refused = await run("agent", "update", "chat", "--description", "new", ...flags)
    assert.equal(refused.code, 1, flags.join(" "))
    assert.match(refused.stderr, message, flags.join(" "))
  }
  assert.equal(await readFile(filename, "utf8"), before, "a refused update changes nothing, the description included")
  await writeFile(path.join(directory, "prompt.md"), "You chat about the project.\n")
  const updated = await run("agent", "update", "chat", "--prompt-file", "prompt.md")
  assert.equal(updated.code, 0, updated.stderr)
  assert.match(updated.stdout, /^Updated chat\./)
  assert.equal(JSON.parse(await readFile(filename, "utf8")).specialists.chat.prompt, "You chat about the project.\n")
  await writeFile(path.join(directory, "empty.md"), " \n")
  assert.match((await run("agent", "update", "chat", "--prompt-file", "empty.md")).stderr, /^The prompt file empty\.md is empty/)
})

test("coder specialty changes round trip through the CLI, with no partial change on invalid settings", async (t) => {
  const { filename, run } = await setUp(t)
  const save = (...args) => run("agent", "update", "code-review", ...args)
  const saved = async () => JSON.parse(await readFile(filename, "utf8")).specialists["code-review"]
  const applied = await save("--role", "coder", "--specialties", "UI,graphics,ui", "--assignment", "require", "--learning", "off")
  assert.equal(applied.code, 0, applied.stderr)
  assert.match(applied.stdout, /new tasks across projects/)
  const agent = await saved()
  assert.deepEqual(agent.specialties, ["ui", "graphics"])
  assert.equal(agent.assignment, "require")
  assert.equal(agent.learning, false)
  for (const flags of [["--specialties", "not/valid"], ["--assignment", "force"], ["--learning", "true"]]) {
    assert.notEqual((await save(...flags)).code, 0)
    assert.deepEqual(await saved(), agent)
  }
  assert.equal((await save("--specialties", "none")).code, 0)
  assert.equal((await saved()).assignment, undefined)
  assert.equal((await save("--role", "reviewer")).code, 0)
  assert.equal((await saved()).learning, undefined)
})
