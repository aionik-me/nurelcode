import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { loadRegistry, saveRegistry, validateRegistry } from "../src/registry.js"
import { buildConfig } from "../src/config.js"
import { doctor } from "../src/endpoints.js"
import { KEY, changed, gatewayRegistry, fakeGateway, folder, run, vacantURL } from "./fixtures/nurel-gateway.js"

test("connect sets a gateway up from its URL and a piped key: @main, coders and a reviewer, the key only in the key store", async (t) => {
  const directory = await folder(t)
  const gateway = await fakeGateway(t, { video: [{ model: "ltx-2.5", state: "ready" }, { model: "fasth3", state: "ready" }] })
  const filename = path.join(directory, "registry", "workflow.json")
  const env = { XDG_CONFIG_HOME: path.join(directory, "config") }
  // Not a gateway: a closed port answers nothing.
  const refused = await run(["--registry", filename, "connect", "http://127.0.0.1:9"], { env })
  assert.equal(refused.code, 1)
  assert.match(refused.stderr, /http:\/\/127\.0\.0\.1:9 is not a nurel gateway: GET \/nurel\/v1\/hello did not answer as one\. For a model server, use nurelcode endpoint add URL\./)
  const wrong = await run(["--registry", filename, "connect", gateway.url], { env, input: "nk-wrong\n" })
  assert.equal(wrong.code, 1)
  assert.match(wrong.stderr, /refused the key in NUREL_CONNECT_KEY \(unauthorized: a valid user key is required\)\. Save your key with nurelcode key set NUREL_CONNECT_KEY/)
  const empty = await run(["--registry", filename, "connect", gateway.url], { env })
  assert.match(empty.stderr, /No key was given and nothing was saved\. Paste your key when connect asks in a terminal, or save it first with nurelcode key set NUREL_CONNECT_KEY\./)
  const connected = await run(["--registry", filename, "connect", gateway.url.replace("http://", ""), "--coders", "2", "--reviewer"], { env, input: `${KEY}\n` })
  assert.equal(connected.code, 0, connected.stderr)
  assert.match(connected.stdout, /Saved NUREL_CONNECT_KEY in .*keys\.json\./)
  assert.match(connected.stdout, /nurel \(system\) at http:\/\/127\.0\.0\.1:\d+, your key: example-user \(infer, lease, admin\), rev 36\./)
  assert.match(connected.stdout, /Roles: @main → pennyroyal, 524,288 tokens, 12 parallel; @coder → qwen36, 262,144 tokens, 8 parallel; @reviewer → ornith, 262,144 tokens, 4 parallel\./)
  assert.match(connected.stdout, /\nModels: 14 \(7 ready, 6 standby, 1 offline\)\.\n/)
  assert.match(connected.stdout, /Saved as provider nurel with 17 models\. Main is now nurel\/main by default: for .* and every project without a choice of its own\.\nCoders: added coder-1, coder-2\. Code reviewers: turned on code-review\.\n/)
  // The team as Mission control shows it: the code reviewer and the council apart, the council off the team's models.
  assert.match(connected.stdout, new RegExp(["Your team, as Mission control shows it:", "  Main            @main · pennyroyal", "  Coders          2 on @coder · qwen36 \\(coder-1, coder-2\\)",
    "  Code reviewers  1 on @reviewer · ornith \\(code-review\\)", "  Council         skeptic on pr-262k, pragmatist on pr-524k, inventor on qwen36-a",
    "                  advisors on decisions \\(/council\\); they review no code", "Restart nurelcode to use it\\."].join("\\n")))
  const mistaken = await run(["--registry", filename, "connect", "--coders", "5"], { env })
  assert.equal(mistaken.code, 1)
  assert.match(mistaken.stderr, /--coders is a setup option/)
  const saved = await loadRegistry(filename)
  assert.deepEqual([saved.main, saved.providers.nurel.kind, saved.providers.nurel.baseURL, saved.providers.nurel.apiKeyEnv], ["nurel/main", "nurel", `${gateway.url}/v1`, "NUREL_CONNECT_KEY"])
  assert.equal(saved.specialists["code-review"].enabled, true)
  assert.deepEqual(Object.entries(saved.council.members).map(([name, member]) => [name, member.model, member.effort]),
    [["skeptic", "nurel/pr-262k", "max"], ["pragmatist", "nurel/pr-524k", "max"], ["inventor", "nurel/qwen36-a", "max"]])
  for (const text of [connected.stdout, connected.stderr, wrong.stderr, await readFile(filename, "utf8")]) assert.doesNotMatch(text, new RegExp(KEY))
  assert.doesNotMatch(await readFile(path.join(directory, "config", "nurelcode", "keys.json"), "utf8"), new RegExp(KEY), "the saved key is sealed")
  buildConfig(saved, filename, directory, { NUREL_CONNECT_KEY: "placeholder" })
  // Run again, the gateway keeps its provider, main and agents, and nothing asks for the key.
  const again = await run(["--registry", filename, "connect", gateway.url], { env })
  assert.equal(again.code, 0, again.stderr)
  assert.match(again.stdout, /Main model stays nurel\/main\.\nYour team, as Mission control shows it:\n/, "nothing to change says no change")
  assert.match(again.stdout, /Backup of the previous registry: .*workflow-before-connect-/)
  assert.deepEqual(Object.keys((await loadRegistry(filename)).specialists).filter((name) => name.startsWith("coder-")), ["coder-1", "coder-2"])
  // doctor checks the gateway by its hello and connect document, and asks no model anything.
  const before = gateway.seen.length
  const checked = await run(["--registry", filename, "doctor", "--probe"], { env, cwd: directory })
  assert.equal(checked.code, 0, checked.stderr)
  const results = JSON.parse(checked.stdout.slice(0, checked.stdout.lastIndexOf("]") + 1))
  assert.deepEqual(results, ["nurel/main", "nurel/reviewer", "nurel/coder"].map((model) => ({ model, ok: true, advertised: true })))
  assert.ok(gateway.seen.slice(before).every((request) => request.url.startsWith("/nurel/v1/")), "doctor never asks a model for anything")
  // connect alone shows the gateway and finds nothing to follow.
  const status = await run(["--registry", filename, "connect"], { env })
  assert.equal(status.code, 0, status.stderr)
  assert.match(status.stdout, /^nurel: nurel \(system\) at .*\nRoles: .*\nModels: 14 .*\nThe registry matches what each gateway offers\.\n$/)
  // Roles: what answers each, and a choice that belongs to this key.
  const roles = await run(["--registry", filename, "connect", "roles"], { env })
  assert.equal(roles.code, 0, roles.stderr)
  assert.match(roles.stdout, /^Role choices for this key \(example-user\) on nurel \(system\):\n {2}@coder +qwen36, pennyroyal \(operator\); qwen36 \(qwen36-a\) answers now, 262,144 tokens/)
  const set = await run(["--registry", filename, "connect", "roles", "set", "coder", "pennyroyal,qwen36"], { env })
  assert.equal(set.code, 0, set.stderr)
  assert.match(set.stdout, /^@coder for this key: pennyroyal, qwen36, your choice; pennyroyal answers now\. Other keys, such as another machine's, keep their own choices; every project with this key uses it\./)
  assert.deepEqual(JSON.parse(gateway.seen.find((request) => request.method === "PUT").body), { coder: ["pennyroyal", "qwen36"] })
  const reset = await run(["--registry", filename, "connect", "roles", "set", "@coder", "default"], { env })
  assert.match(reset.stdout, /^@coder for this key: back to the gateway's choice/)
  assert.deepEqual(JSON.parse(gateway.seen.filter((request) => request.method === "PUT")[1].body), { coder: null })
  assert.match((await run(["--registry", filename, "connect", "roles", "set", "coder", "nope"], { env })).stderr, /offers your key no model named nope/)
  // @video's chain is video engines, listed as such and checked against them, not the chat models.
  assert.match(roles.stdout, /\n {2}@video +ltx-2\.5, fasth3 \(operator, video engines\); ltx-2\.5 answers now\n/)
  assert.match(roles.stdout, /\n@video takes video engines \(ltx-2\.5, fasth3\): a plain take runs on the first, pinned frames or references on the first that takes them\.\n$/)
  const video = await run(["--registry", filename, "connect", "roles", "set", "video", "fasth3,ltx-2.5"], { env })
  assert.equal(video.code, 0, video.stderr)
  assert.match(video.stdout, /^@video for this key: fasth3, ltx-2\.5, your choice; fasth3 answers now\./)
  assert.match((await run(["--registry", filename, "connect", "roles", "set", "video", "qwen36"], { env })).stderr, /offers your key no video engine named qwen36; it offers ltx-2\.5, fasth3/)
  assert.match((await run(["--registry", filename, "agents", "--coders", "2"], { env })).stderr, /--coders applies to endpoint add, connect, not agents/)
  assert.ok(gateway.seen.filter((request) => request.authorization).every((request) => typeof request.agent === "string" && request.agent.length > 0 && request.agent.length <= 128),
    "setup, status, doctor and role commands name their agent on authenticated metadata requests")
})

test("connect --provider naming a provider that is not a gateway says so, and what to run, instead of looking for gateways", async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, validateRegistry(JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))))
  const env = { XDG_CONFIG_HOME: path.join(directory, "config") }
  const server = await run(["--registry", filename, "connect", "--provider", "ollama"], { env })
  assert.equal(server.code, 1)
  assert.match(server.stderr, /ollama is not a nurel gateway: it is a model server \(ollama\)\. nurelcode doctor checks it; nurelcode connect URL sets up a gateway, and nurelcode connect lists those set up \(none yet\)/)
  assert.doesNotMatch(server.stdout, /No nurel gateway is set up|Looking for one/)
  const unknown = await run(["--registry", filename, "connect", "--provider", "nowhere"], { env })
  assert.equal(unknown.code, 1)
  assert.match(unknown.stderr, /No provider named nowhere is set up\. nurelcode connect URL sets up a gateway/)
})

test("endpoint add takes the connect path for a gateway, with the key variable it names", async (t) => {
  const directory = await folder(t)
  const gateway = await fakeGateway(t)
  const filename = path.join(directory, "workflow.json")
  const env = { MY_GATEWAY_KEY: KEY, XDG_CONFIG_HOME: path.join(directory, "config") }
  assert.match((await run(["--registry", filename, "endpoint", "add", gateway.url, "--key-env", "MY_GATEWAY_KEY", "--model", "qwen36"], { env })).stderr, /is a nurel gateway: it offers its roles and models together, so leave out --model/)
  const added = await run(["--registry", filename, "endpoint", "add", gateway.url, "--key-env", "MY_GATEWAY_KEY"], { env })
  assert.equal(added.code, 0, added.stderr)
  assert.match(added.stdout, /Main is now nurel\/main by default: for .* and every project without a choice of its own\./)
  assert.doesNotMatch(added.stdout, /Saved MY_GATEWAY_KEY/, "a key the environment holds is not saved again")
  assert.equal((await loadRegistry(filename)).providers.nurel.apiKeyEnv, "MY_GATEWAY_KEY")
})

test("connect and endpoint add say a gateway moved to the address it answers at now, and what followed it", async (t) => {
  const directory = await folder(t)
  const gateway = await fakeGateway(t)
  const filename = path.join(directory, "workflow.json")
  const env = { NUREL_CONNECT_KEY: KEY, XDG_CONFIG_HOME: path.join(directory, "config") }
  const old = await vacantURL()
  await saveRegistry(filename, await gatewayRegistry())
  // Any host can answer with a gateway's id: without the user's word, it is sent no key and nothing moves.
  const before = await loadRegistry(filename)
  before.providers.nurel.baseURL = `${old}/v1`
  await saveRegistry(filename, validateRegistry(before))
  const unconfirmed = await run(["--registry", filename, "connect", gateway.url], { env })
  assert.equal(unconfirmed.code, 1)
  assert.match(unconfirmed.stderr, new RegExp(`${gateway.url} answers as nurel \\(system\\), which is set up at ${old}; nothing was sent to it and nothing changed\\. If that gateway moved there, connect to it again and confirm \\(--yes without a terminal\\)\\.`))
  assert.ok(gateway.seen.every((request) => request.authorization === undefined), "the saved key went nowhere")
  assert.equal((await loadRegistry(filename)).providers.nurel.baseURL, `${old}/v1`)
  // connect sets the team's counts; endpoint add, the gateway set up at the old address again, keeps them.
  for (const args of [["connect", gateway.url, "--coders", "4", "--reviewers", "2", "--yes"], ["endpoint", "add", gateway.url, "--yes"]]) {
    const before = await loadRegistry(filename)
    before.providers.nurel.baseURL = `${old}/v1`
    await saveRegistry(filename, validateRegistry(before))
    const moved = await run(["--registry", filename, ...args], { env })
    assert.equal(moved.code, 0, moved.stderr)
    assert.match(moved.stdout, new RegExp(`\\nnurel \\(system\\) moved from ${new URL(old).host} to ${new URL(gateway.url).host}: main, 4 coders, 2 reviewers and 3 council members follow\\.\\nSaved as provider nurel with 17 models\\.`))
    assert.deepEqual(Object.entries((await loadRegistry(filename)).providers).map(([id, provider]) => [id, provider.baseURL]), [["nurel", `${gateway.url}/v1`]])
  }
})

test("a second gateway gets a key variable of its own: neither is sent the other's key, nor saves its own over it", async (t) => {
  const directory = await folder(t)
  const first = await fakeGateway(t)
  const second = await fakeGateway(t, { key: "nk-second-gateway-key", gateway: { id: "nurel-lab", name: "nurel (lab)" } })
  const filename = path.join(directory, "workflow.json")
  const env = { XDG_CONFIG_HOME: path.join(directory, "config") }
  const added = await run(["--registry", filename, "connect", first.url], { env, input: `${KEY}\n` })
  assert.equal(added.code, 0, added.stderr)
  const connected = await run(["--registry", filename, "connect", second.url], { env, input: "nk-second-gateway-key\n" })
  assert.equal(connected.code, 0, connected.stderr)
  assert.match(connected.stdout, /Saved NUREL_CONNECT_KEY_NUREL_LAB in /)
  assert.ok(second.seen.every((request) => request.authorization !== `Bearer ${KEY}`), "the first gateway's key never went to the second")
  assert.deepEqual(Object.values((await loadRegistry(filename)).providers).map((provider) => [provider.gateway.id, provider.apiKeyEnv]),
    [["nurel-system", "NUREL_CONNECT_KEY"], ["nurel-lab", "NUREL_CONNECT_KEY_NUREL_LAB"]])
  // Each key is still its gateway's own: connecting either again asks for nothing.
  for (const gateway of [first, second]) {
    const again = await run(["--registry", filename, "connect", gateway.url], { env })
    assert.equal(again.code, 0, again.stderr)
  }
})

test("doctor reports a model that cannot serve, a refused key and an unreachable gateway, and never probes", async (t) => {
  const gateway = await fakeGateway(t, { doc: () => changed({ ornith: { state: "standby" }, pennyroyal: { state: "standby" } }) })
  const registry = await gatewayRegistry()
  registry.providers.nurel.baseURL = `${gateway.url}/v1`
  registry.specialists.pinned = { kind: "agent", enabled: true, model: "nurel/deepseek", description: "on a standby model", steps: 32 }
  const results = await doctor(validateRegistry(registry), true, { NUREL_CONNECT_KEY: KEY })
  assert.ok(results.every((item) => item.ok), JSON.stringify(results))
  assert.match(results.find((item) => item.model === "nurel/reviewer").warning, /^@reviewer has no model that can serve it now \(ornith is standby\)/)
  assert.match(results.find((item) => item.model === "nurel/deepseek").warning, /deepseek is not loaded on the gateway now \(standby\)/)
  assert.match(results.find((item) => item.model === "nurel/main").warning, /the gateway gives it 262,144 tokens of context now and the registry has 524,288; model sync records the new budget/)
  assert.ok(!gateway.seen.some((request) => request.url.startsWith("/v1/")), "no prompt and no model list from the engines")
  const refused = await doctor(registry, false, { NUREL_CONNECT_KEY: "nk-wrong" })
  assert.ok(refused.every((item) => !item.ok && /nurelcode key set NUREL_CONNECT_KEY/.test(item.error)), JSON.stringify(refused))
  registry.providers.nurel.baseURL = "http://127.0.0.1:9/v1"
  const down = await doctor(registry, false, { NUREL_CONNECT_KEY: KEY })
  assert.match(down[0].error, /does not answer as a nurel gateway \(GET \/nurel\/v1\/hello\)/)
})

test("connect --creatives uses the gateway role through a backend change and leaves an existing council intact", async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "registry", "workflow.json")
  const doc = changed()
  doc.roles.creative = doc.models.filter((item) => item.state === "ready" && item.caps.tools).slice(0, 2).map((item) => item.alias)
  const gateway = await fakeGateway(t, { doc: () => doc })
  const connect = (...args) => run(["--registry", filename, "connect", gateway.url, ...args], {
    env: { XDG_CONFIG_HOME: path.join(directory, "config") }, input: KEY + "\n",
  })
  const first = await connect("--coders", "1", "--creatives", "1", "--reviewers", "1", "--council", "0")
  assert.equal(first.code, 0, first.stderr)
  assert.match(first.stdout, /Creative coders: added creative/)
  const registry = await loadRegistry(filename)
  assert.equal(registry.specialists.creative.model, "nurel/creative")
  assert.equal(registry.providers.nurel.models.creative.id, "@creative")
  assert.equal(registry.providers.nurel.models.creative.gateway.serves, doc.roles.creative[0])
  assert.match(buildConfig(registry, filename, directory, { NUREL_CONNECT_KEY: KEY }).agent.nurel.prompt, /visual refinement/)
  doc.roles.creative.reverse()
  doc.rev++
  const again = await connect("--creatives", "1")
  assert.equal(again.code, 0, again.stderr)
  const updated = await loadRegistry(filename)
  assert.deepEqual(updated.council, registry.council)
  assert.deepEqual(updated.specialists, registry.specialists)
  assert.equal(updated.providers.nurel.models.creative.gateway.serves, doc.roles.creative[0])
})

test("connect capacity reports live starts and unknown pools without changing the registry", async (t) => {
  const filename = path.join(await folder(t), "workflow.json")
  const gateway = await fakeGateway(t, { doc: () => changed({ ornith: { capacity: {
    mode: "shadow", in_use: 1, waiting: 0, background_starts: 0, reason: "reserve" } } }) })
  const registry = await gatewayRegistry()
  registry.providers.nurel.baseURL = gateway.url + "/v1"
  await saveRegistry(filename, registry)
  const before = await readFile(filename, "utf8")
  const result = await run(["--registry", filename, "connect", "capacity", "--provider", "nurel"], { env: { NUREL_CONNECT_KEY: KEY } })
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /ornith · 0 background starts · reserve/)
  assert.match(result.stdout, /capacity unknown/)
  assert.equal(await readFile(filename, "utf8"), before)
})

test("connect loras reads the caller's live video catalog without rendering or exposing restricted entries", async (t) => {
  const directory = await folder(t)
  const server = await fakeGateway(t, { video: [{ model: "ink-engine", state: "ready", loras: [
    { name: "sketch", intent: "ink", revision: "a8bc", default_weight: 0.65, requires_first_frame: true, exclusive: true },
    { name: "manual", explicit_only: true, authorized: true }, { name: "unlisted", explicit_only: true },
    { name: "retired", available: false }, { name: "denied", authorized: false },
  ] }] })
  const filename = path.join(directory, "workflow.json")
  const registry = await gatewayRegistry()
  registry.providers.nurel.baseURL = server.url + "/v1"
  await saveRegistry(filename, registry)
  const env = { XDG_CONFIG_HOME: path.join(directory, "config"), [registry.providers.nurel.apiKeyEnv]: KEY }
  const report = await run(["--registry", filename, "connect", "loras", "--provider", "nurel"], { env, cwd: directory })
  assert.equal(report.code, 0, report.stderr)
  assert.match(report.stdout, /ink-engine\n +sketch · intent ink · first frame · use alone · default 0.65 · revision a8bc/)
  assert.match(report.stdout, /manual · explicit name only/)
  assert.doesNotMatch(report.stdout, /unlisted|retired|denied|Bearer/)
  assert.equal(server.seen.some((entry) => entry.method === "POST"), false)
})

test("connect loras follows the video gateway when Main only handles text", async (t) => {
  const directory = await folder(t)
  const main = await fakeGateway(t)
  const media = await fakeGateway(t, { key: "nk-media-gateway-key", gateway: { id: "media", name: "Media" },
    video: [{ model: "vendor/ink:v2", state: "ready", loras: [{ name: "sketch" }] }] })
  const filename = path.join(directory, "workflow.json")
  const registry = await gatewayRegistry()
  registry.providers.nurel.baseURL = main.url + "/v1"
  registry.providers.art = { ...registry.providers.nurel, apiKeyEnv: "SECOND_KEY", baseURL: media.url + "/v1", gateway: { id: "media", name: "Media" } }
  await saveRegistry(filename, registry)
  const env = { XDG_CONFIG_HOME: path.join(directory, "config"), [registry.providers.nurel.apiKeyEnv]: KEY, SECOND_KEY: "nk-media-gateway-key" }
  const report = await run(["--registry", filename, "connect", "loras"], { env, cwd: directory })
  assert.equal(report.code, 0, report.stderr)
  assert.match(report.stdout, /Video adapters on art\n +vendor\/ink:v2\n +sketch/)
  assert.equal([...main.seen, ...media.seen].some((entry) => entry.method === "POST"), false)
})
