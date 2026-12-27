import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { createInterface } from "node:readline"
import { chmod, mkdir, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { currentKey, keyMachine, keyStore, loadKeys, registryKeyNames } from "../src/keys.js"
import { removeLast } from "./fixtures/remove-last.js"

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url))

async function folder(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-keys-"))
  removeLast(t, directory)
  return directory
}

// A stand-in for macOS security: it keeps items in memory and records every call.
function fakeSecurity() {
  const items = new Map()
  const calls = []
  const run = async (args, input) => {
    calls.push({ args, input })
    const name = args[args.indexOf("-s") + 1]
    if (args[0] === "find-generic-password") return items.has(name) ? { code: 0, stdout: `${items.get(name)}\n` } : { code: 44, stdout: "" }
    if (args[0] === "add-generic-password") {
      const [first, second] = input.split("\n")
      if (first !== second) return { code: 1, stdout: "" }
      items.set(name, first)
      return { code: 0, stdout: "" }
    }
    if (args[0] === "delete-generic-password") return items.delete(name) ? { code: 0, stdout: "" } : { code: 44, stdout: "" }
  }
  return { items, calls, run }
}

test("on macOS a key is a Keychain item whose value travels only on stdin", async (t) => {
  const security = fakeSecurity()
  const home = await folder(t)
  const store = keyStore({ platform: "darwin", env: { USER: "ada", HOME: home }, run: security.run })
  await store.set("NUREL_MAIN40_API_KEY", "s3cret")
  assert.equal(await store.get("NUREL_MAIN40_API_KEY"), "s3cret")
  assert.equal(await store.get("ABSENT_KEY"), undefined, "a missing item is absent, not an error")
  assert.ok(security.calls.every((call) => !call.args.includes("s3cret")), "the value is never an argument")
  assert.deepEqual(security.calls[0].args, ["add-generic-password", "-U", "-a", "ada", "-s", "NUREL_MAIN40_API_KEY", "-w"])
  assert.equal(await store.remove("NUREL_MAIN40_API_KEY"), true)
  assert.equal(await store.remove("NUREL_MAIN40_API_KEY"), false)
  await assert.rejects(keyStore({ platform: "darwin", env: { USER: "ada", HOME: home }, run: async () => ({ code: 51, stdout: "" }) }).get("X"), /could not read X/)
  // Each save and removal replaced the marker under the Keychain's home, which holds no key.
  const marker = path.join(home, "Library", "Application Support", "NurelCode")
  assert.doesNotMatch(await readFile(path.join(marker, "keychain.changed"), "utf8"), /s3cret/)
  assert.deepEqual(await readdir(marker), ["keychain.changed"])
})

test("a Keychain save that kept another value, as when security read its own terminal prompt, is never reported as saved", async (t) => {
  // security with a controlling terminal ignores stdin and saves whatever is typed at its prompt.
  const security = fakeSecurity()
  const ignoring = async (args, input) => args[0] === "add-generic-password" ? security.run(args, "\n\n") : security.run(args, input)
  const store = keyStore({ platform: "darwin", env: { USER: "ada", HOME: await folder(t) }, run: ignoring })
  await assert.rejects(store.set("NUREL_MAIN40_API_KEY", "s3cret"), /did not keep the value entered for NUREL_MAIN40_API_KEY; run nurelcode key set NUREL_MAIN40_API_KEY again/)
  assert.equal(await store.get("NUREL_MAIN40_API_KEY"), "", "an empty saved value reads as empty, never as the key")
})

test("elsewhere, or by choice, keys live in a file only the user can read", async (t) => {
  const config = await folder(t)
  const env = { XDG_CONFIG_HOME: config, NURELCODE_KEY_STORE: "file" }
  const store = keyStore({ platform: "darwin", env })
  await store.set("NUREL_GPU45_API_KEY", "dummy-gpu45-plain-value")
  await store.set("OTHER_KEY", "def")
  const file = path.join(config, "nurelcode", "keys.json")
  assert.equal(store.where, file)
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  assert.equal((await stat(path.dirname(file))).mode & 0o777, 0o700)
  assert.equal(await store.get("NUREL_GPU45_API_KEY"), "dummy-gpu45-plain-value")
  assert.equal(await store.remove("OTHER_KEY"), true)
  // Names stay readable; values are sealed with the machine key kept beside the file.
  const saved = JSON.parse(await readFile(file, "utf8"))
  assert.deepEqual([saved.version, Object.keys(saved.keys)], [2, ["NUREL_GPU45_API_KEY"]])
  assert.doesNotMatch(await readFile(file, "utf8"), /dummy-gpu45-plain-value/)
  assert.equal((await stat(path.join(path.dirname(file), "keys.secret"))).mode & 0o777, 0o600)
  assert.equal(keyStore({ platform: "linux", env: { XDG_CONFIG_HOME: config } }).where, file, "the file is the store outside macOS")
})

test("saved keys fill only what the environment lacks", async (t) => {
  const security = fakeSecurity()
  security.items.set("SAVED_KEY", "from-keychain")
  security.items.set("EXPORTED_KEY", "stale")
  const store = keyStore({ platform: "darwin", env: { USER: "ada", HOME: await folder(t) }, run: security.run })
  const env = { EXPORTED_KEY: "from-shell" }
  assert.deepEqual(await loadKeys(["SAVED_KEY", "EXPORTED_KEY", "MISSING_KEY", "SAVED_KEY"], env, store), ["SAVED_KEY"])
  assert.deepEqual(Object.keys(env), ["EXPORTED_KEY", "SAVED_KEY", "NURELCODE_SAVED_KEYS"])
  assert.deepEqual([env.EXPORTED_KEY, env.SAVED_KEY], ["from-shell", "from-keychain"], "an exported key wins; a missing one stays missing")
  assert.match(env.NURELCODE_SAVED_KEYS, /^SAVED_KEY:[0-9a-f]{16}$/, "the word of which keys came from the store holds no value")
  // One the environment was given from the store follows the key saved since; the shell's own stays.
  security.items.set("SAVED_KEY", "changed-in-keychain")
  assert.deepEqual(await loadKeys(["SAVED_KEY", "EXPORTED_KEY"], env, store), ["SAVED_KEY"])
  assert.deepEqual([env.EXPORTED_KEY, env.SAVED_KEY], ["from-shell", "changed-in-keychain"])
  assert.deepEqual(await loadKeys(["SAVED_KEY"], env, store), [], "nothing changed since")
  assert.deepEqual(registryKeyNames({ providers: { a: { apiKeyEnv: "B_KEY" }, b: {}, c: { apiKeyEnv: "A_KEY" }, d: { apiKeyEnv: "B_KEY" } } }), ["A_KEY", "B_KEY"])
})

function run(args, { env, input, script = cli, limited = false }) {
  return new Promise((resolve, reject) => {
    const child = spawn(limited ? "/bin/sh" : process.execPath,
      limited ? ["-c", 'ulimit -n 64 && exec "$@"', "nurel-key-fixture", process.execPath, script, ...args] : [script, ...args],
      { env: { PATH: process.env.PATH, ...env } })
    const output = { stdout: "", stderr: "" }
    child.stdout.on("data", (chunk) => { output.stdout += chunk })
    child.stderr.on("data", (chunk) => { output.stderr += chunk })
    child.once("error", reject)
    child.once("close", (code) => resolve({ ...output, code }))
    child.stdin.on("error", () => {})
    child.stdin.end(input ?? "")
  })
}

test("nurelcode key saves a piped value, lists where each provider key comes from, and removes it", async (t) => {
  const config = await folder(t)
  const registry = path.join(config, "registry.json")
  await writeFile(registry, JSON.stringify({ main: "lan/glm", providers: { lan: { kind: "openai-compatible", baseURL: "http://127.0.0.1:1/v1", models: { glm: { id: "glm", tools: true } } },
    cards: { kind: "openai-compatible", baseURL: "http://127.0.0.1:2/v1", apiKeyEnv: "CARDS_KEY", models: { coder: { id: "q", tools: true } } },
    cloud: { kind: "openai-compatible", baseURL: "http://127.0.0.1:3/v1", apiKeyEnv: "CLOUD_KEY", models: {} } }, specialists: {} }))
  const env = { XDG_CONFIG_HOME: config, NURELCODE_KEY_STORE: "file" }
  const saved = await run(["key", "set", "CARDS_KEY"], { env, input: "card-secret\n" })
  assert.equal(saved.code, 0, saved.stderr)
  assert.match(saved.stdout, /^Saved CARDS_KEY in .*keys\.json\. nurelcode uses it whenever CARDS_KEY is not set/)
  assert.doesNotMatch(saved.stdout + saved.stderr, /card-secret/)
  const listed = await run(["key", "list", "--registry", registry], { env: { ...env, CLOUD_KEY: "x" } })
  assert.equal(listed.stdout, `CARDS_KEY  saved in ${path.join(config, "nurelcode", "keys.json")}\nCLOUD_KEY  set in this shell\n`)
  assert.equal((await run(["key", "set", "CARDS_KEY"], { env, input: "" })).code, 1, "an empty value saves nothing")
  assert.match((await run(["key", "set", "not-a-name"], { env, input: "x" })).stderr, /is not an environment variable name/)
  // Without a terminal a key is removed only with --yes, and never waits for an answer.
  const unconfirmed = await run(["key", "remove", "CARDS_KEY"], { env })
  assert.deepEqual([unconfirmed.code, unconfirmed.stdout], [1, ""])
  assert.match(unconfirmed.stderr, /^Nothing removed: CARDS_KEY stays in .*keys\.json: there is no terminal to confirm in; run it again with --yes to go ahead\.\n$/)
  assert.match((await run(["key", "list", "--registry", registry], { env })).stdout, /^CARDS_KEY {2}saved in /)
  assert.match((await run(["key", "remove", "CARDS_KEY", "--yes"], { env })).stdout, /^Removed CARDS_KEY/)
  assert.match((await run(["key", "list", "--registry", registry], { env })).stdout, /^CARDS_KEY {2}missing: run nurelcode key set CARDS_KEY\n/)
})

test("independent stores in one process serialize saves and removals without losing other keys", async (t) => {
  const env = { XDG_CONFIG_HOME: await folder(t), NURELCODE_KEY_STORE: "file" }
  const first = keyStore({ platform: "linux", env })
  const second = keyStore({ platform: "linux", env })
  await first.set("DUMMY_KEEP", "dummy-keep")
  await first.set("DUMMY_REMOVE", "dummy-remove")
  const results = await Promise.allSettled([
    first.set("DUMMY_ALPHA", "dummy-alpha"), second.set("DUMMY_BETA", "dummy-beta"), second.remove("DUMMY_REMOVE"),
  ])
  assert.ok(results.every((item) => item.status === "fulfilled"))
  assert.deepEqual(Object.keys(JSON.parse(await readFile(first.where, "utf8")).keys).sort(), ["DUMMY_ALPHA", "DUMMY_BETA", "DUMMY_KEEP"])
  assert.deepEqual(await Promise.all(["DUMMY_KEEP", "DUMMY_ALPHA", "DUMMY_BETA", "DUMMY_REMOVE"].map((name) => first.get(name))), ["dummy-keep", "dummy-alpha", "dummy-beta", undefined])
  assert.equal(await first.get("constructor"), undefined, "missing keys never come from Object.prototype")
  assert.deepEqual((await readdir(path.dirname(first.where))).filter((name) => name.endsWith(".tmp")), [])
})

test("independent processes preserve every concurrent key update and removal", async (t) => {
  const env = { XDG_CONFIG_HOME: await folder(t), NURELCODE_KEY_STORE: "file" }
  const store = keyStore({ platform: "linux", env })
  await store.set("DUMMY_KEEP", "dummy-keep")
  await store.set("DUMMY_REMOVE", "dummy-remove")
  const updates = Array.from({ length: 4 }, (_, worker) => Array.from({ length: 3 }, (_, key) => ({
    operation: "set", name: `DUMMY_WORKER_${worker}_${key}`, value: `dummy-${worker}-${key}`,
  })))
  const children = await Promise.allSettled(updates.map((actions) => run([], {
    env, script: fileURLToPath(new URL("./fixtures/key-store-worker.js", import.meta.url)),
    input: JSON.stringify({ actions: [...actions, { operation: "remove", name: "DUMMY_REMOVE" }] }),
  })))
  assert.ok(children.every((item) => item.status === "fulfilled" && item.value.code === 0))
  const expected = { DUMMY_KEEP: "dummy-keep", ...Object.fromEntries(updates.flat().map((item) => [item.name, item.value])) }
  assert.deepEqual(Object.keys(JSON.parse(await readFile(store.where, "utf8")).keys).sort(), Object.keys(expected).sort())
  assert.deepEqual(Object.fromEntries(await Promise.all(Object.keys(expected).map(async (name) => [name, await store.get(name)]))), expected)
  assert.deepEqual((await readdir(path.dirname(store.where))).filter((name) => name.endsWith(".tmp")), [])
})

test("a real child file-I/O failure preserves the previously saved file", { skip: process.platform === "win32" }, async (t) => {
  const env = { XDG_CONFIG_HOME: await folder(t), NURELCODE_KEY_STORE: "file" }
  const store = keyStore({ platform: "linux", env })
  await store.set("DUMMY_KEEP", "private-dummy-original")
  const before = await readFile(store.where, "utf8")
  const child = await run([], { env, limited: true,
    script: fileURLToPath(new URL("./fixtures/key-store-worker.js", import.meta.url)), input: JSON.stringify({ fault: "descriptors" }) })
  assert.equal(child.code, 0, child.stderr)
  const result = JSON.parse(child.stdout)
  assert.equal(result.exhausted, true, "the fault is real and limited to the owned child")
  assert.equal(result.failed, true)
  assert.doesNotMatch(child.stdout + child.stderr, /private-dummy-original/)
  assert.equal(await readFile(store.where, "utf8"), before)
  assert.deepEqual((await readdir(path.dirname(store.where))).filter((name) => name.endsWith(".tmp")), [])
})

Array.of("private-dummy-stored-prefix", JSON.stringify({ DUMMY_KEY: { value: "private-dummy-stored-prefix" } }),
  JSON.stringify(["private-dummy-stored-prefix"]), "null").forEach((contents, index) => {
  test(`malformed or invalid saved data stays unchanged and never reaches CLI diagnostics: ${index}`, async (t) => {
    const env = { XDG_CONFIG_HOME: await folder(t), NURELCODE_KEY_STORE: "file" }
    const store = keyStore({ platform: "linux", env })
    await mkdir(path.dirname(store.where), { recursive: true, mode: 0o700 })
    await writeFile(store.where, contents, { mode: 0o600 })
    const result = await run(["key", "set", "DUMMY_NEW"], { env, input: "dummy-new-value\n" })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /Saved API key file is unreadable or invalid/)
    assert.doesNotMatch(result.stdout + result.stderr, /private-dummy|dummy-new-value/)
    assert.equal(await readFile(store.where, "utf8"), contents)
    await assert.rejects(store.get("DUMMY_KEY"), /Saved API key file is unreadable or invalid/)
    const target = {}
    await loadKeys(["DUMMY_KEY"], target, store)
    assert.deepEqual(target, {}, "an unreadable store never puts invalid data in the environment")
  })
})

test("saving tightens an existing directory and replaces a permissive old key file", async (t) => {
  const env = { XDG_CONFIG_HOME: await folder(t), NURELCODE_KEY_STORE: "file" }
  const store = keyStore({ platform: "linux", env })
  await mkdir(path.dirname(store.where), { recursive: true })
  await chmod(path.dirname(store.where), 0o755)
  await writeFile(store.where, JSON.stringify({ DUMMY_KEEP: "dummy-keep" }), { mode: 0o644 })
  await store.set("DUMMY_NEW", "dummy-new")
  assert.equal((await stat(path.dirname(store.where))).mode & 0o777, 0o700)
  assert.equal((await stat(store.where)).mode & 0o777, 0o600)
  assert.equal(await store.get("DUMMY_KEEP"), "dummy-keep")
})

test("a machine key a crash left empty or cut short is made again while no sealed keys need it, and never replaced while they do", async (t) => {
  const config = await folder(t)
  const env = { XDG_CONFIG_HOME: config, NURELCODE_KEY_STORE: "file" }
  const file = path.join(config, "nurelcode", "keys.json")
  const secret = path.join(path.dirname(file), "keys.secret")
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  // Created, then the machine stopped before its bytes were written.
  await writeFile(secret, "", { mode: 0o600 })
  const store = keyStore({ platform: "linux", env })
  await store.set("DUMMY_KEY", "dummy-value")
  assert.equal((await readFile(secret)).length, 32)
  assert.equal((await stat(secret)).mode & 0o777, 0o600)
  assert.equal(await store.get("DUMMY_KEY"), "dummy-value")
  assert.deepEqual((await readdir(path.dirname(file))).filter((name) => name.endsWith(".tmp")), [], "no temporary file is left")
  // The sealed keys need the key it holds: one damaged since is never replaced, and every use says why.
  await writeFile(secret, Buffer.alloc(7))
  for (const attempt of [() => store.set("OTHER_KEY", "dummy-other"), () => store.get("DUMMY_KEY")])
    await assert.rejects(attempt(), (error) => error.message.includes(`sealed with the machine key ${secret}, which is missing or damaged`) && !error.message.includes("dummy"))
  assert.equal((await readFile(secret)).length, 7, "the damaged key is kept as it was")
})

test("a keys file saved before sealing is still read, and sealed on the next save", async (t) => {
  const config = await folder(t)
  const env = { XDG_CONFIG_HOME: config, NURELCODE_KEY_STORE: "file" }
  const file = path.join(config, "nurelcode", "keys.json")
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  await writeFile(file, JSON.stringify({ OLD_KEY: "dummy-old-plain" }), { mode: 0o600 })
  const store = keyStore({ platform: "linux", env })
  assert.equal(await store.get("OLD_KEY"), "dummy-old-plain")
  await store.set("NEW_KEY", "dummy-new")
  assert.doesNotMatch(await readFile(file, "utf8"), /dummy-old-plain|dummy-new/)
  assert.deepEqual([await store.get("OLD_KEY"), await store.get("NEW_KEY")], ["dummy-old-plain", "dummy-new"])
})

test("a process reads a key saved after it started, and one changed since, at its next lookup; a key the shell exported still wins", async (t) => {
  const config = await folder(t)
  const env = { XDG_CONFIG_HOME: config, NURELCODE_KEY_STORE: "file" }
  const file = path.join(config, "nurelcode", "keys.json")
  assert.equal(currentKey("GATE_KEY", env), undefined, "nothing saved yet")
  // Saved by nurelcode key set in another process: this one has it at its next lookup, no restart.
  const saved = await run(["key", "set", "GATE_KEY"], { env, input: "first-gate-value\n" })
  assert.equal(saved.code, 0, saved.stderr)
  assert.equal(currentKey("GATE_KEY", env), "first-gate-value")
  assert.equal(currentKey("GATE_KEY", { ...env, GATE_KEY: "from-shell" }), "from-shell", "the shell's export wins")
  // Unchanged, the file is not read again: unreadable now, the key is still the one read.
  await chmod(file, 0o000)
  assert.equal(currentKey("GATE_KEY", env), "first-gate-value", "a stat, not a read, while the file is unchanged")
  await chmod(file, 0o600)
  // Changed by another store, the next lookup reads it again.
  await keyStore({ platform: "linux", env }).set("GATE_KEY", "second-gate-value")
  assert.equal(currentKey("GATE_KEY", env), "second-gate-value")
  // A value the environment was given from the store before gives way to the key saved since.
  const given = { ...env }
  await loadKeys(["GATE_KEY"], given)
  await keyStore({ platform: "linux", env }).set("GATE_KEY", "third-gate-value")
  assert.equal(given.GATE_KEY, "second-gate-value")
  assert.equal(currentKey("GATE_KEY", given), "third-gate-value")
  await keyStore({ platform: "linux", env }).remove("GATE_KEY")
  assert.equal(currentKey("GATE_KEY", given), "second-gate-value", "removed, what the environment was given stays")
  assert.equal(currentKey("GATE_KEY", env), undefined)
  // A process that looks the key up says nothing of it.
  await keyStore({ platform: "linux", env }).set("GATE_KEY", "logged-never-value")
  const child = await new Promise((resolve) => {
    const output = []
    const script = `import { currentKey } from ${JSON.stringify(new URL("../src/keys.js", import.meta.url).href)}; process.stdout.write(String(currentKey("GATE_KEY") === "logged-never-value"))`
    const spawned = spawn(process.execPath, ["--input-type=module", "-e", script], { env: { PATH: process.env.PATH, ...env } })
    spawned.stdout.on("data", (chunk) => output.push(chunk))
    spawned.stderr.on("data", (chunk) => output.push(chunk))
    spawned.once("close", () => resolve(Buffer.concat(output).toString("utf8")))
  })
  assert.equal(child, "true", "found, and nothing else written")
})

// A stand-in for macOS security on PATH, for processes this test starts: items in a private file,
// and each call (the caller's pid, the operation, the name; never a value) in another.
const FAKE_SECURITY = `#!${process.execPath}
const fs = require("node:fs")
const path = require("node:path")
const args = process.argv.slice(2)
const name = args[args.indexOf("-s") + 1]
const file = path.join(__dirname, "..", "keychain.json")
const items = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {}
fs.appendFileSync(path.join(__dirname, "..", "calls.log"), process.ppid + " " + args[0] + " " + name + "\\n")
const input = fs.readFileSync(0, "utf8")
const save = () => fs.writeFileSync(file, JSON.stringify(items))
if (args[0] === "find-generic-password") {
  if (!Object.hasOwn(items, name)) process.exit(44)
  process.stdout.write(items[name] + "\\n")
} else if (args[0] === "add-generic-password") {
  const [first, second] = input.split("\\n")
  if (first !== second) process.exit(1)
  items[name] = first
  save()
} else if (args[0] === "delete-generic-password") {
  if (!Object.hasOwn(items, name)) process.exit(44)
  delete items[name]
  save()
} else process.exit(1)
`

// Each store, in processes of its own: the Keychain (a fake security on PATH, never the real one) and
// the keys file, both under a private home.
// The Keychain's items belong to the user, not to a config folder: nurelcode key set run with XDG
// folders other than the running process's still reaches it. The keys file is the one its folder names.
// marker: the folder of the store's marker, under the private home.
Array.of({ store: "the Keychain", env: {}, cli: { XDG_CONFIG_HOME: "cli-config" }, marker: path.join("Library", "Application Support", "NurelCode"), skip: process.platform !== "darwin" },
  { store: "the keys file", env: { NURELCODE_KEY_STORE: "file" }, cli: {}, marker: path.join(".config", "nurelcode"), skip: false }).forEach((item) => {
  test(`a key saved with nurelcode key set in another process reaches a running process at its next request, in ${item.store}; an exported key still wins`, { skip: item.skip }, async (t) => {
    const directory = await folder(t)
    const home = path.join(directory, "home")
    await mkdir(path.join(directory, "bin"))
    await mkdir(home)
    await writeFile(path.join(directory, "bin", "security"), FAKE_SECURITY, { mode: 0o700 })
    const env = { ...item.env, PATH: `${path.join(directory, "bin")}${path.delimiter}${process.env.PATH}`, HOME: home, USER: "nurel-keys-fixture",
      XDG_CONFIG_HOME: path.join(home, ".config") }
    const cli = { ...env, ...Object.fromEntries(Object.entries(item.cli).map(([name, folder]) => [name, path.join(directory, folder)])) }
    const seen = []
    const server = createServer((request, response) => {
      seen.push({ provider: request.url.split("/")[1], authorization: request.headers.authorization })
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(JSON.stringify({ data: [] }))
    })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    t.after(async () => {
      const closed = new Promise((resolve) => server.close(resolve))
      server.closeAllConnections()
      await closed
    })
    const base = `http://127.0.0.1:${server.address().port}`
    const providers = [["serve", "SERVE_KEY"], ["later", "LATER_KEY"], ["shell", "SHELL_KEY"]].map(([id, name]) => ({ id, kind: "openai-compatible", baseURL: `${base}/${id}/v1`, apiKeyEnv: name, models: {} }))
    assert.equal((await run(["key", "set", "SERVE_KEY"], { env: cli, input: "dummy-first-serve\n" })).code, 0)

    // The running process: SERVE_KEY from the store, LATER_KEY not saved yet, SHELL_KEY exported in its shell.
    const worker = spawn(process.execPath, [fileURLToPath(new URL("./fixtures/key-request-worker.js", import.meta.url)), JSON.stringify(providers)],
      { env: { ...env, SHELL_KEY: "dummy-exported-shell" } })
    t.after(() => worker.kill())
    const output = createInterface({ input: worker.stdout })[Symbol.asyncIterator]()
    const errors = []
    worker.stderr.on("data", (chunk) => errors.push(chunk))
    assert.equal((await output.next()).value, "ready", Buffer.concat(errors).toString("utf8"))
    // What each provider got: the Authorization header of the request, or why none was sent.
    const request = async () => {
      worker.stdin.write("request\n")
      const outcomes = JSON.parse((await output.next()).value)
      const sent = seen.splice(0)
      return Object.fromEntries(providers.map((provider, index) => [provider.id, outcomes[index] === "sent" ? sent.find((entry) => entry.provider === provider.id).authorization : outcomes[index]]))
    }
    const finds = async () => (await readFile(path.join(directory, "calls.log"), "utf8").catch(() => "")).split("\n").filter((entry) => entry.startsWith(`${worker.pid} find-generic-password `))

    const before = { serve: "Bearer dummy-first-serve", later: "Missing LATER_KEY", shell: "Bearer dummy-exported-shell" }
    assert.deepEqual(await request(), before)
    assert.deepEqual(await request(), before)
    if (item.store === "the Keychain") assert.deepEqual((await finds()).sort(), [`${worker.pid} find-generic-password LATER_KEY`, `${worker.pid} find-generic-password SERVE_KEY`], "asked once, as it started; an unchanged store is not asked again")

    // Another process replaces one key, saves the missing one and one the running process's shell exports.
    for (const [name, value] of [["SERVE_KEY", "dummy-second-serve"], ["LATER_KEY", "dummy-later"], ["SHELL_KEY", "dummy-saved-shell"]]) {
      const saved = await run(["key", "set", name], { env: cli, input: `${value}\n` })
      assert.equal(saved.code, 0, saved.stderr)
      assert.match(saved.stdout, /with no restart: running checks and requests from their next one, agents once nothing runs\.\n$/)
    }
    const after = { serve: "Bearer dummy-second-serve", later: "Bearer dummy-later", shell: "Bearer dummy-exported-shell" }
    assert.deepEqual(await request(), after, "the next request carries the keys saved now")
    assert.deepEqual(await request(), after)
    if (item.store === "the Keychain") {
      assert.deepEqual((await finds()).slice(2).sort(), [`${worker.pid} find-generic-password LATER_KEY`, `${worker.pid} find-generic-password SERVE_KEY`],
        "asked again once after the change, only for the keys it took from the Keychain")
      assert.doesNotMatch(await readFile(path.join(home, item.marker, "keychain.changed"), "utf8"), /dummy/, "the marker holds no key")
    }

    // A store whose folder refuses even the stat is no saved key: what the process was given before, never a throw.
    if (process.getuid?.() !== 0) {
      await chmod(path.join(home, item.marker), 0o000)
      const refused = await request().finally(() => chmod(path.join(home, item.marker), 0o700))
      assert.deepEqual(refused, { serve: "Bearer dummy-first-serve", later: "Missing LATER_KEY", shell: "Bearer dummy-exported-shell" })
      assert.deepEqual(await request(), after, "readable again, unchanged: the keys read after the save")
      if (item.store === "the Keychain") assert.equal((await finds()).length, 4)
    }
    worker.stdin.end()
  })
})

test("a missing key names the machine it is missing on when NurelCode runs on one reached over ssh", () => {
  assert.equal(keyMachine({ USER: "ada" }), undefined)
  assert.match(keyMachine({ USER: "ada", SSH_CONNECTION: "10.0.0.2 50000 10.0.0.1 22" }), /^ada@.+/)
})

test("a key-store directory that refuses a stat is a missing key at lookup and never rejects a provider probe", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const config = await folder(t)
  const env = { XDG_CONFIG_HOME: config, NURELCODE_KEY_STORE: "file" }
  await keyStore({ env }).set("PRIVATE_KEY", "dummy-private-key")
  assert.equal(currentKey("PRIVATE_KEY", env), "dummy-private-key")
  const { headers } = await import("../src/endpoints.js")
  const { providerProbe } = await import("../src/providers-view.js")
  const provider = { kind: "openai-compatible", baseURL: "http://127.0.0.1:9/v1", apiKeyEnv: "PRIVATE_KEY", models: {} }
  await chmod(config, 0o000)
  try {
    assert.equal(currentKey("PRIVATE_KEY", env), undefined, "an earlier cache entry cannot bypass the unreadable directory")
    assert.equal(currentKey("PRIVATE_KEY", { ...env, PRIVATE_KEY: "dummy-from-shell" }), "dummy-from-shell", "an export still wins")
    assert.throws(() => headers(provider, env), /Missing PRIVATE_KEY/)
    assert.deepEqual(await providerProbe({ providers: { private: provider }, env, fetch: () => assert.fail("a missing key makes no request") }), { health: {}, ollama: {} })
  } finally { await chmod(config, 0o700) }
  assert.equal(currentKey("PRIVATE_KEY", env), "dummy-private-key", "access restored, the next lookup has the saved key")
})
