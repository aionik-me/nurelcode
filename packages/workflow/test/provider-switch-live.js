import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { keyStore } from "../src/keys.js"
import { providerRunProof } from "./fixtures/provider-run-proof.js"

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`Real provider switching, end to end (local model servers; npm test never runs it).
Usage: node test/provider-switch-live.js --models FIRST,SECOND [--ollama URL] [--openrouter MODEL]
In a private project, HOME and key store: connects Ollama (default ${"http://127.0.0.1:11434/v1"}) with
FIRST as main and has a headless run create a file; then adds OpenRouter for agents (with no key it
must not get in the way), moves main to SECOND and has a run edit the file. With --openrouter MODEL
and OPENROUTER_API_KEY in this machine's key store, main then moves to that OpenRouter model for a
third edit. Each run's completed replies must name its full main provider/model in NurelCode's run
record and leave the file as asked. Evidence (registry, run output, records, summary.json) stays in
the printed folder.`)
  process.exit(0)
}

const option = (name) => { const at = process.argv.indexOf(`--${name}`); return at < 0 ? undefined : process.argv[at + 1] }
const models = (option("models") ?? process.env.NURELCODE_LIVE_MODELS ?? "").split(",").filter(Boolean)
if (models.length !== 2) throw new Error("Name two tool-capable models the Ollama server has: --models FIRST,SECOND")
const ollama = option("ollama") ?? "http://127.0.0.1:11434/v1"
const cloud = option("openrouter")
const launcher = fileURLToPath(new URL("../../../bin/nurelcode", import.meta.url))
const root = await mkdtemp(path.join(tmpdir(), "nurel-provider-switch-"))
const project = path.join(root, "project")
const registry = path.join(project, ".nurel", "workflow.json")
// The user's key reaches the private store only when an OpenRouter step runs; it is never printed.
const key = cloud ? await keyStore().get("OPENROUTER_API_KEY").catch(() => undefined) : undefined
const folders = Object.fromEntries(["home", "config", "data", "cache", "state"].map((name) => [name, path.join(root, name)]))
const env = { PATH: process.env.PATH, TERM: "xterm-256color", LANG: "en_US.UTF-8", HOME: folders.home, XDG_CONFIG_HOME: folders.config, XDG_DATA_HOME: folders.data,
  XDG_CACHE_HOME: folders.cache, XDG_STATE_HOME: folders.state, NURELCODE_KEY_STORE: "file", NURELCODE_UPDATE_CHECK: "off", ...key ? { OPENROUTER_API_KEY: key } : {} }
const steps = []
console.log(`Evidence: ${root}`)
await Promise.all([project, ...Object.values(folders)].map((folder) => mkdir(folder, { recursive: true })))
await nurel(["--version"], 60000)
await git("init", "-q", "-b", "main")
await writeFile(path.join(project, "README.md"), "# provider switch\n")
await git("add", "-A")
await git("-c", "user.name=NurelCode", "-c", "user.email=check@nurelcode.invalid", "commit", "-qm", "start")

await connect(ollama, models[0], true)
await task("Create a file named hello.txt containing exactly the word hi. Then reply with the single word done.", "hi")
await connect("https://openrouter.ai/api/v1", "cohere/north-mini-code:free", false)
await connect(ollama, models[1], true)
await task("Append a second line with the word there to hello.txt. Then reply with the single word done.", "hi\nthere")
if (cloud && key) {
  await connect("https://openrouter.ai/api/v1", cloud, true)
  await task("Append a third line with the word cloud to hello.txt. Then reply with the single word done.", "hi\nthere\ncloud")
}
await writeFile(path.join(root, "summary.json"), JSON.stringify({ steps, openrouter: cloud ? Boolean(key) : "not asked" }, null, 2))
console.log(`Verified provider switching on real models${cloud && !key ? " (OpenRouter skipped: no OPENROUTER_API_KEY in the key store)" : ""}`)

// Adds a model server's model, as main when asked; records the main the registry then names.
async function connect(url, model, main) {
  await nurel(["--registry", registry, "endpoint", "add", url, "--model", model, ...main ? ["--main"] : []], 120000)
  const saved = JSON.parse(await readFile(registry, "utf8")).main
  steps.push({ connected: url, model, main: saved })
  console.log(`Connected ${model} at ${url}${main ? `; main is ${saved}` : " for agents"}`)
}

// A headless run on the current main: it must run on that main and leave hello.txt as `expected`.
async function task(message, expected) {
  const main = JSON.parse(await readFile(registry, "utf8")).main
  const started = Date.now()
  const step = steps.length
  const recording = path.join(root, `run-${step}`)
  const output = await nurel(["--registry", registry, "run", "--record", recording, "--", "run", message], 900000)
  await writeFile(path.join(root, `run-${step}.out`), output)
  const proof = providerRunProof(JSON.parse(await readFile(path.join(recording, "record.json"), "utf8")), main)
  const text = (await readFile(path.join(project, "hello.txt"), "utf8").catch(() => "")).trim()
  steps.push({ main, ...proof, record: path.join(recording, "record.json"), seconds: Math.round((Date.now() - started) / 1000), file: text })
  if (text !== expected) throw new Error(`hello.txt holds ${JSON.stringify(text)}, not ${JSON.stringify(expected)}`)
  console.log(`Ran on ${main} in ${steps.at(-1).seconds} s; hello.txt is as asked`)
}

function nurel(args, timeout) {
  return run(launcher, args, timeout)
}

function git(...args) {
  return run("git", args, 30000)
}

function run(command, args, timeout) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] })
    const output = []
    child.stdout.on("data", (chunk) => output.push(chunk))
    child.stderr.on("data", (chunk) => output.push(chunk))
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      // A descendant still holding the inherited pipes must not hold this run past its kill: they are
      // released once what the child wrote has had a second to drain.
      setTimeout(() => { child.stdout.destroy(); child.stderr.destroy() }, 1000).unref()
    }, timeout)
    child.once("error", reject)
    child.once("close", (code) => {
      clearTimeout(timer)
      const text = Buffer.concat(output).toString()
      if (code === 0) return resolve(text)
      reject(new Error(`${path.basename(command)} ${args.filter((arg) => !arg.includes(" ")).join(" ")} exited ${code}: ${text.trim().split("\n").slice(-3).join(" ")}`))
    })
  })
}
