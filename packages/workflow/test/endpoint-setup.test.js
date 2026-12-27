import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, realpath, writeFile, stat, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"
import { loadRegistry } from "../src/registry.js"
import { buildConfig } from "../src/config.js"
import { newRegistry } from "../src/endpoint-setup.js"
import { RUNTIME } from "../src/engine/index.js"
import { removeLast } from "./fixtures/remove-last.js"

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url))
const entry = fileURLToPath(new URL("../src/entry.js", import.meta.url))
const setup = fileURLToPath(new URL("../../../setup.sh", import.meta.url))

async function temporary(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-endpoint-setup-"))
  removeLast(t, directory)
  // A runtime stand-in: it reports the tested version and runs nothing.
  await writeFile(path.join(directory, "runtime"), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${RUNTIME.version}; exit 0; fi\nexit 0\n`, { mode: 0o755 })
  return directory
}

// Setup's own options for a temporary folder: the runtime stand-in, no install, no shell changes.
const setupArgs = (directory, filename) => [setup, "--registry", filename, "--runtime", path.join(directory, "runtime"), "--no-install", "--no-shell", "--bin-dir", path.join(directory, "bin")]

// No saved key or developer setting reaches a test; CI is unset, so a terminal is asked.
function environment(directory, extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(NURELCODE_|NUREL_|OPENCODE_)/.test(key) && key !== "CI"))
  return { ...env, NURELCODE_KEY_STORE: "file", XDG_CONFIG_HOME: path.join(directory, "config"), ...extra }
}

async function execute(command, args, cwd, env = process.env) {
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
  const output = []
  const errors = []
  child.stdout.on("data", (chunk) => output.push(chunk))
  child.stderr.on("data", (chunk) => errors.push(chunk))
  // A child that ended on a signal has no code: its signal, and a spawn error, go with what it wrote,
  // so a failure says how the command ended (a gate run once saw code null and nothing else).
  const failed = once(child, "error").then(([error]) => error)
  const [code, signal] = await once(child, "close")
  const error = await Promise.race([failed, Promise.resolve(undefined)])
  return { code, output: Buffer.concat(output).toString(), errors: `${Buffer.concat(errors)}${signal ? `\n[ended on ${signal}]` : ""}${error ? `\n[spawn error: ${error.message}]` : ""}` }
}

// A model server stand-in on this machine at a port the system picks. It lists its models and
// answers setup's probe: a streamed reply carrying the marker, a tool call echoing it, and the
// reply after the tool's result. key: the bearer token it wants. seen: the requests it got.
async function modelServer(t, models, { key } = {}) {
  const seen = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    seen.push({ url: request.url, authorization: request.headers.authorization })
    response.setHeader("content-type", "application/json")
    if (key && request.headers.authorization !== `Bearer ${key}`) return response.writeHead(401).end("{}")
    if (request.url === "/v1/models") return response.end(JSON.stringify({ object: "list", data: models.map((id) => ({ id, object: "model" })) }))
    if (request.url !== "/v1/chat/completions") return response.writeHead(404).end("{}")
    const body = JSON.parse(Buffer.concat(chunks).toString())
    const marker = JSON.stringify(body.messages).match(/nurel-[a-f0-9-]+/)[0]
    const event = body.tools ? { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "workflow_echo", arguments: JSON.stringify({ value: marker }) } }] }, finish_reason: "tool_calls" }] }
      : { choices: [{ delta: { content: marker }, finish_reason: "stop" }] }
    response.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  return { url: `http://127.0.0.1:${server.address().port}/v1`, seen }
}

test("a setup without a terminal or a URL sets up no model server, exits 0 and says how to add one", async (t) => {
  const directory = await temporary(t)
  const filename = path.join(directory, "workflow.json")
  const result = await execute("sh", setupArgs(directory, filename), directory, environment(directory))
  assert.equal(result.code, 0, result.output + result.errors)
  assert.doesNotMatch(result.output + result.errors, /Discovering|Cannot reach|192\.168\.231\.21|ECONNREFUSED/)
  assert.match(result.output, /No model server is set up yet\. Add the one for the main model with nurelcode endpoint add URL --main/)
  assert.match(result.output, /Main: none yet/)
  const saved = await loadRegistry(filename)
  assert.equal(saved.main, null)
  assert.deepEqual(saved.providers, {})
  assert.deepEqual(saved, await newRegistry())
  // Commands that need a main model say how to add one.
  for (const command of [["doctor"], ["run"], ["config"], ["discover", "local", "--select-main"]]) {
    const refused = await execute(process.execPath, [cli, "--registry", filename, ...command], directory, environment(directory))
    assert.equal(refused.code, 1, command.join(" "))
    assert.match(refused.errors, /No model server is set up yet/, command.join(" "))
  }
  // init writes the same registry and names no server either.
  const initialized = path.join(directory, "init.json")
  const init = await execute(process.execPath, [cli, "--registry", initialized, "init"], directory, environment(directory))
  assert.equal(init.code, 0, init.errors)
  assert.match(init.output, /No model server is set up yet/)
  assert.deepEqual(await loadRegistry(initialized), saved)
  const again = await execute(process.execPath, [cli, "--registry", initialized, "init"], directory, environment(directory))
  assert.equal(again.code, 1)
  assert.equal(again.errors, `${initialized} already exists; init never replaces it\n`)
  const picked = await execute(process.execPath, [cli, "--registry", path.join(directory, "other.json"), "init", "--main-model", "glm"], directory, environment(directory))
  assert.equal(picked.code, 1)
  assert.match(picked.errors, /endpoint add URL --main --model ID/)
})

test("--main-url picks main from the server it names, and setup's checks pass against it", async (t) => {
  const directory = await temporary(t)
  const server = await modelServer(t, ["only-model"])
  const filename = path.join(directory, "workflow.json")
  const result = await execute("sh", [...setupArgs(directory, filename), "--main-url", server.url], directory, environment(directory))
  assert.equal(result.code, 0, result.output + result.errors)
  assert.match(result.output, /Discovering the main model at http:\/\/127\.0\.0\.1:\d+\/v1/)
  assert.match(result.output, /Setup, model checks and runtime configuration loading passed/)
  const saved = await loadRegistry(filename)
  assert.deepEqual(Object.keys(saved.providers), ["local"])
  assert.equal(saved.main, "local/main")
  assert.equal(saved.providers.local.baseURL, server.url)
  assert.equal(saved.providers.local.models.main.id, "only-model")
  assert.ok(server.seen.some((request) => request.url === "/v1/chat/completions"), "the probe reached the named server")
})

test("endpoint add asks the server for its models, adds them, makes one main and never writes the key", async (t) => {
  const directory = await temporary(t)
  const server = await modelServer(t, ["alpha-7b", "beta:latest"], { key: "server-secret" })
  const filename = path.join(directory, "nested", "workflow.json")
  const env = environment(directory, { SERVER_KEY: "server-secret" })
  const add = (...args) => execute(process.execPath, [cli, "--registry", filename, "endpoint", "add", ...args], directory, env)
  const misplaced = await add(server.url, "--key-env", "SERVER_KEY", "--coders", "3")
  assert.equal(misplaced.code, 1)
  assert.match(misplaced.errors, /--coders requires a Nurel Connect gateway/)
  await assert.rejects(stat(filename), { code: "ENOENT" })
  // The server wants a key and none is named: its answer is the error, and nothing is created.
  const unkeyed = await add(server.url)
  assert.equal(unkeyed.code, 1)
  assert.match(unkeyed.errors, /\/v1\/models: HTTP 401/)
  await assert.rejects(stat(filename), { code: "ENOENT" })
  const several = await add(server.url, "--key-env", "SERVER_KEY", "--main")
  assert.equal(several.code, 1)
  assert.match(several.errors, /lists 2 models \(alpha-7b, beta:latest\); choose the main one with --model ID/)
  const added = await add(server.url.replace("http://", ""), "--key-env", "SERVER_KEY", "--main", "--model", "beta:latest")
  assert.equal(added.code, 0, added.errors)
  // A new setup's first main model is every project's.
  assert.match(added.output, /Created .*workflow\.json\nAdded local \(http:\/\/127\.0\.0\.1:\d+\/v1\) with local\/beta\. Main is now local\/beta by default: for \/.* and every project without a choice of its own\. Restart nurelcode to use it\./)
  const first = await loadRegistry(filename)
  assert.equal(first.main, "local/beta")
  assert.deepEqual(Object.keys(first.providers.local.models), ["beta"])
  assert.equal(first.providers.local.apiKeyEnv, "SERVER_KEY")
  assert.ok(server.seen.some((request) => request.authorization === "Bearer server-secret"), "the key reached the server")
  // Added again, the server keeps its provider and gains the model it lacked, after a backup.
  const more = await add(server.url, "--key-env", "SERVER_KEY")
  assert.equal(more.code, 0, more.errors)
  assert.match(more.output, /Backup of the previous registry: .*workflow-before-endpoint-add-/)
  const second = await loadRegistry(filename)
  assert.deepEqual(Object.keys(second.providers.local.models), ["beta", "alpha-7b"])
  assert.equal(second.main, "local/beta")
  assert.deepEqual(JSON.parse(await readFile((await readdir(path.join(directory, "nested", "backups"))).map((name) => path.join(directory, "nested", "backups", name))[0], "utf8")), first)
  // Another server under a name in use is refused; under its own name it is added beside.
  const other = await modelServer(t, ["gamma"])
  const clash = await add(other.url, "--name", "local")
  assert.equal(clash.code, 1)
  assert.match(clash.errors, /local already names http:\/\/127\.0\.0\.1:\d+\/v1; choose another name/)
  const named = await add(other.url, "--name", "review-box")
  assert.equal(named.code, 0, named.errors)
  const saved = await loadRegistry(filename)
  assert.deepEqual(Object.keys(saved.providers), ["local", "review-box"])
  for (const text of [unkeyed.output + unkeyed.errors, added.output, more.output, named.output, await readFile(filename, "utf8")]) assert.doesNotMatch(text, /server-secret/)
  buildConfig(saved, filename, directory, { SERVER_KEY: "placeholder" })
})

// The nurelcode command started in one folder for a project in another: --workspace, wherever it is on
// the command line, names the project. Every project shares one registry (NURELCODE_REGISTRY, as the
// installed command sets it, also for cli.js started directly); a project's choices are kept in it, and
// nothing is written in any project's folder.
test("--workspace anywhere on the command line names the project, whose choices go in the one shared registry, from another folder", async (t) => {
  const directory = await temporary(t)
  const [projectServer, sharedServer] = [await modelServer(t, ["project-model"]), await modelServer(t, ["shared-model"])]
  const [caller, project, bare] = await Promise.all(["caller", "project", "bare"].map(async (name) => { await mkdir(path.join(directory, name)); return realpath(path.join(directory, name)) }))
  const shared = path.join(directory, "shared", "workflow.json")
  const env = environment(directory, { NURELCODE_REGISTRY: shared })
  const nurelcode = async (...args) => {
    const result = await execute(process.execPath, [entry, ...args], caller, env)
    assert.equal(result.code, 0, `${args.join(" ")}\n${result.output}${result.errors}`)
    return result.output
  }
  assert.match(await nurelcode("endpoint", "add", sharedServer.url, "--model", "shared-model", "--main"), /^Created .*shared\/workflow\.json\n/)
  // --workspace after the subcommand, before it, and as --workspace=DIR.
  assert.match(await nurelcode("endpoint", "add", projectServer.url, "--name", "proj", "--model", "project-model", "--main", "--workspace", project),
    new RegExp(`^Added proj .* Main for ${project} is now proj/project-model; other projects keep theirs\\.`))
  assert.equal((await loadRegistry(shared)).main, "local/shared-model", "the default stays")
  assert.equal((await loadRegistry(shared, project)).main, "proj/project-model")
  for (const folder of [caller, project]) await assert.rejects(stat(path.join(folder, ".nurel")), { code: "ENOENT" }, "nothing is written in a project's folder")
  assert.match(await nurelcode("--workspace", project, "list"), /^Main: proj\/project-model \(this project\) /)
  assert.match(await nurelcode(`--workspace=${project}`, "list"), /^Main: proj\/project-model \(this project\) /)
  const checked = JSON.parse((await nurelcode("doctor", "--workspace", project, "--runtime", path.join(directory, "runtime"))).match(/^\[[\s\S]*?\n\]/)[0])
  assert.deepEqual(checked.map((item) => [item.model, item.ok]), [["proj/project-model", true]])
  // A model's strengths describe the model, which every project shares.
  assert.match(await nurelcode("model", "strengths", "proj/project-model", "fast", "--workspace", project), /proj\/project-model is good for: fast\./)
  assert.deepEqual((await loadRegistry(shared)).providers.proj.models["project-model"].strengths, ["fast"])
  // Another project, and the caller's folder, use the default; the project's own folder without
  // --workspace is the project.
  assert.match(await nurelcode("--workspace", bare, "list"), /^Main: local\/shared-model \(default\) /)
  assert.match(await nurelcode("list"), /^Main: local\/shared-model \(default\) /)
  assert.match((await execute(process.execPath, [entry, "list"], project, env)).output, /^Main: proj\/project-model \(this project\) /)
  // --registry names another registry over the shared one.
  const other = path.join(directory, "other.json")
  await writeFile(other, JSON.stringify({ ...await loadRegistry(shared), projects: undefined }))
  assert.match(await nurelcode("--workspace", project, "list", "--registry", other), /^Main: local\/shared-model \(default\) /)
  // Started as cli.js, the registry is the shared one too.
  for (const [args, cwd] of [[["list", "--workspace", project], caller], [["list"], project]]) {
    const direct = await execute(process.execPath, [cli, ...args], cwd, env)
    assert.match(direct.output, /^Main: proj\/project-model \(this project\) /, direct.errors)
  }
})

// The user's report: "each session model changes, changes another project all together". The installed
// command in two project folders on its one shared registry: a model chosen in one is that project's,
// a server added in one is there for both, and --default makes a choice every project's default.
test("a model chosen in one project folder is that project's, a server added there is every project's, and --default makes it every project's", async (t) => {
  const directory = await temporary(t)
  const [first, second] = [await modelServer(t, ["first-model"]), await modelServer(t, ["x-model", "y-model"])]
  const [a, b] = await Promise.all(["a", "b"].map(async (name) => { await mkdir(path.join(directory, name)); return realpath(path.join(directory, name)) }))
  const shared = path.join(directory, "shared", "workflow.json")
  const env = environment(directory, { NURELCODE_REGISTRY: shared })
  const nurelcode = async (cwd, ...args) => {
    const result = await execute(process.execPath, [entry, ...args], cwd, env)
    assert.equal(result.code, 0, `${args.join(" ")}\n${result.output}${result.errors}`)
    return result.output
  }
  // The first main model of a new setup is every project's.
  assert.match(await nurelcode(a, "endpoint", "add", first.url, "--model", "first-model", "--main"), new RegExp(`Main is now local/first-model by default: for ${a} and every project without a choice of its own\\.`))
  assert.match(await nurelcode(a, "endpoint", "add", second.url, "--name", "second"), /Added second .* with 2 models: second\/x-model, second\/y-model\./)
  assert.ok((await loadRegistry(shared, b)).providers.second, "a server added in A is there for B")
  assert.equal((await loadRegistry(shared, b)).main, "local/first-model", "without being selected there")
  // Main chosen in A, as the CLI started in A: A's alone.
  assert.equal(await nurelcode(a, "model", "select", "second/x-model"), `Main for ${a} is now second/x-model; other projects keep theirs. Restart the workflow session to apply.\n`)
  assert.match(await nurelcode(a, "list"), /^Main: second\/x-model \(this project\)  http:\/\/127\.0\.0\.1:\d+\/v1\nSelected agent: nurel \(default\)\n/)
  assert.match(await nurelcode(b, "list"), /^Main: local\/first-model \(default\)  /)
  assert.equal((await loadRegistry(shared)).main, "local/first-model")
  // --default: every project's default, and A follows it again.
  assert.equal(await nurelcode(a, "model", "select", "second/y-model", "--default"), `Main is now second/y-model by default: for ${a} and every project without a choice of its own. Restart the workflow session to apply.\n`)
  assert.match(await nurelcode(a, "list"), /^Main: second\/y-model \(default\)  /)
  assert.match(await nurelcode(b, "list"), /^Main: second\/y-model \(default\)  /)
  assert.equal((await loadRegistry(shared)).projects, undefined, "A has no choice of its own left")
  // --default goes only with a choice.
  const offered = await execute(process.execPath, [entry, "model", "offer", "second/x-model", "--default"], a, env)
  assert.equal(offered.code, 1)
  assert.match(offered.errors, /^--default applies to agent select, agent update, model select, effort set, effort reset, not model offer/)
})

// Answers each prompt when it shows, in order, through a terminal as a user's setup has one.
const driver = `
import json, os, pty, select, signal, sys, time
answers = json.loads(sys.argv[1])
pid, fd = pty.fork()
if pid == 0:
    os.execvp("sh", ["sh"] + sys.argv[2:])
out, step, deadline = b"", 0, time.time() + 90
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

test("in a terminal, setup asks for the main server and servers for agents, lists their models and saves them", { skip: !existsSync("/usr/bin/python3") && "python3 is needed to drive a terminal" }, async (t) => {
  const directory = await temporary(t)
  const main = await modelServer(t, ["alpha-7b", "beta:latest"])
  const agents = await modelServer(t, ["reviewer-14b"], { key: "agents-secret" })
  const filename = path.join(directory, "workflow.json")
  const answers = [["Add a short command for NurelCode?", "no"], ["Look for model servers on your network", "no"], ["Main model server URL", main.url], ["API key, if the server needs one", ""], ["Main model [1]", "2"],
    ["Add another server for agents", "http://127.0.0.1:9/v1"], ["API key, if the server needs one", ""],
    ["Try another URL", agents.url.replace("http://", "")], ["API key, if the server needs one", "AGENTS_KEY"], ["Add another server for agents", ""], ["How many council members", "2"]]
  const result = await execute("/usr/bin/python3", ["-I", "-c", driver, JSON.stringify(answers), ...setupArgs(directory, filename)], directory,
    environment(directory, { AGENTS_KEY: "agents-secret", TERM: "dumb" }))
  assert.equal(result.code, 0, result.errors)
  const transcript = result.output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
  assert.match(transcript, /\nCHILD-EXIT 0\n$/, transcript)
  assert.match(transcript, /NurelCode needs a model server for its main model\. For example:\n {2}http:\/\/HOST:PORT\/v1 +llama\.cpp, SGLang or vLLM\n {2}http:\/\/127\.0\.0\.1:11434\/v1 +Ollama on this machine\n {2}https:\/\/openrouter\.ai\/api\/v1 +OpenRouter/)
  assert.match(transcript, /Main model server URL \(Enter to skip\): /)
  assert.match(transcript, / {2}1\) alpha-7b\n {2}2\) beta:latest\n/)
  assert.match(transcript, /Main model: beta:latest/)
  assert.match(transcript, /Cannot reach http:\/\/127\.0\.0\.1:9\/v1\/models/)
  assert.match(transcript, /Found 1 model: reviewer-14b/)
  assert.match(transcript, /Setup, model checks and runtime configuration loading passed/)
  // The council is shown on the models the servers serve, and two of its members seated, as the summary says.
  assert.match(transcript, /The council deliberates on decisions when you or main ask with \/council; it reviews no code\. Its members, each at its model's most effort:\n {2}skeptic {5}on alpha-7b: /)
  assert.match(transcript, /Your team, as Mission control shows it:\n {2}Main {12}beta:latest\n {2}Coders {10}none\n {2}Code reviewers {2}none; off: code-review\n {2}Council {9}skeptic on alpha-7b, pragmatist on reviewer-14b\n/)
  assert.doesNotMatch(transcript, /agents-secret/)
  const saved = await loadRegistry(filename)
  assert.equal(saved.main, "local/beta")
  assert.deepEqual(Object.keys(saved.providers), ["local", "local-1"])
  assert.deepEqual(Object.keys(saved.providers.local.models), ["alpha-7b", "beta"])
  assert.deepEqual(saved.providers["local-1"].models["reviewer-14b"].id, "reviewer-14b")
  assert.equal(saved.providers["local-1"].apiKeyEnv, "AGENTS_KEY")
  assert.doesNotMatch(await readFile(filename, "utf8"), /agents-secret/)
  assert.ok(agents.seen.some((request) => request.authorization === "Bearer agents-secret"), "the agents server was asked with its key")
})

test("in a terminal, a key pasted at setup is saved in the key store and only its name reaches the registry", { skip: !existsSync("/usr/bin/python3") && "python3 is needed to drive a terminal" }, async (t) => {
  const directory = await temporary(t)
  const main = await modelServer(t, ["alpha-7b"], { key: "pasted-dummy-secret" })
  const filename = path.join(directory, "workflow.json")
  const answers = [["Add a short command for NurelCode?", "no"], ["Look for model servers on your network", "no"], ["Main model server URL", main.url], ["API key, if the server needs one", "pasted-dummy-secret"],
    ["Save the key as", ""], ["Add another server for agents", ""], ["How many council members", "s"]]
  // The file store under the test's own config folder: never the user's Keychain.
  const result = await execute("/usr/bin/python3", ["-I", "-c", driver, JSON.stringify(answers), ...setupArgs(directory, filename)], directory,
    environment(directory, { TERM: "dumb", NURELCODE_KEY_STORE: "file" }))
  assert.equal(result.code, 0, result.errors)
  const transcript = result.output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
  assert.match(transcript, /Save the key as NUREL_HOST1_API_KEY\?/)
  assert.match(transcript, /Saved NUREL_HOST1_API_KEY in /)
  assert.match(transcript, /\n {2}Council {9}the first launch sets it up on the models your servers serve; \/council changes it\n/, "a council skipped is left to the first launch")
  assert.doesNotMatch(transcript, /pasted-dummy-secret/, "the key is never echoed")
  const saved = await loadRegistry(filename)
  assert.equal(saved.providers[saved.main.split("/")[0]].apiKeyEnv, "NUREL_HOST1_API_KEY")
  assert.doesNotMatch(await readFile(filename, "utf8"), /pasted-dummy-secret/)
  assert.ok(main.seen.some((request) => request.authorization === "Bearer pasted-dummy-secret"), "the server was asked with the pasted key")
})

test("a missing registry says how to set one up and keeps its ENOENT code for the commands that start one", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-missing-registry-"))
  removeLast(t, directory)
  const filename = path.join(directory, ".nurel", "workflow.json")
  await assert.rejects(loadRegistry(filename), (error) => error.code === "ENOENT"
    && error.message === `No NurelCode settings at ${filename} yet: add a model server with nurelcode endpoint add URL --main, or a nurel gateway with nurelcode connect URL, or start nurelcode in a terminal and set one up there`)
})
