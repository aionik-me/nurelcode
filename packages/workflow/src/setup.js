import { parseArgs, promisify } from "node:util"
import { readFile, writeFile, mkdir, access } from "node:fs/promises"
import { execFile, spawn } from "node:child_process"
import { createInterface } from "node:readline/promises"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { keptChoices, loadRegistry, validateRegistry, updateRegistry, resolveModel, setMainModelID, backupRegistry, NO_MAIN } from "./registry.js"
import { privateEnvironment } from "./privacy.js"
import { endpointURL, selectModel } from "./agents.js"
import { catalogModelFields } from "./catalog.js"
import { newRegistry, unnamedMain, serverProvider, readEndpoint, addEndpoint, activeProviders } from "./endpoint-setup.js"
import { keyStore, loadKeys, KEY_NAME, secretInput } from "./keys.js"
import { formatFound, localRanges, parseRange, scanRange } from "./lan-scan.js"
import { connectModels, gatewayHello, gatewayRoot } from "./nurel-connect.js"
import { confirmMove, gatewayKeyName, keyedDocument } from "./connect-command.js"
import { chooseTeam, chooseCouncil, withTeam, teamSummary, pinnedMainProblem } from "./setup-team.js"
import { proposeCouncil, withProposedCouncil } from "./council-defaults.js"
import { readRuntimeVersion, locate, runtimeNotice, pinRuntime, privateBinary, PRIVATE_RUNTIME } from "./runtime.js"
import { RIPGREP, RUNTIME } from "./engine/index.js"
import { inspectRipgrep, provideRipgrep, ripgrepNotice } from "./ripgrep.js"
import { freeShort, readLauncher, shortProblem, writeLaunchers } from "./shortcut.js"

const root = fileURLToPath(new URL("../../../", import.meta.url))
const usage = `NurelCode setup (macOS/Linux, Node.js 22+). On a new machine run ./install,
which also offers to install Node.js; ./setup.sh runs setup alone.

  ./setup.sh                         Install the runtime and shortcut, initialize, discover and probe;
                                    in a terminal, asks for your model servers when none is set up
  ./setup.sh --skip-probe            Set up without contacting model servers (and without asking)
  ./setup.sh --main-url URL [--main-model ID] [--main-kind ollama] [--main-key-env NAME]
                                    Set or update the main inference endpoint
  ./setup.sh --main-model ID         Select a server model without changing its URL
  ./setup.sh --runtime PATH          Use an existing compatible runtime executable
  ./setup.sh --no-install            Fail if the private runtime is missing; no download
                                    (an older private runtime is then kept, not upgraded,
                                    and ripgrep is not fetched)
  ./setup.sh --bin-dir DIR           Shortcut directory (default: ~/.local/bin or ~/bin when
                                    already on PATH, else ~/.local/bin added to PATH)
  ./setup.sh --short NAME            Also install NurelCode as NAME, a short command beside nurelcode
                                    (--short no for none); in a terminal setup asks once, suggesting ncode
  ./setup.sh --no-shell              Leave startup files and Fish universal paths alone
  ./setup.sh --shell-file FILE       Explicit startup file (.fish for Fish syntax)
  ./setup.sh --registry FILE         Shared registry (default: checkout/.nurel/workflow.json)
  ./setup.sh --main-context TOKENS   Set the main model's context limit

Re-running preserves settings except explicitly supplied --main-* options.
No model server is assumed: without --main-url, setup asks in a terminal, and
otherwise sets up none and says how to add one (nurelcode endpoint add URL --main).
For a nurel gateway it then asks how many coders and code reviewers, and for any
server shows the council it sets up (advisors asked with /council, on models the
coders and code reviewers do not use); it ends with the team as Mission control
shows it. Image generation, image reading, video and image-to-3D models are
plugins, added afterwards with nurelcode plugin add NAME or /plugins (main's own
model reads images when it takes them; nothing else is set up for images by default).
A supplied URL discovers the main ID unless --main-model or --skip-probe is given.
--main-key-env names the variable holding the server's key; save the key itself
with nurelcode key set NAME.
Shared slot agents follow the main URL and ID; their roles and limits are retained.
If discovery fails, correct the URL and re-run setup, or supply --main-model ID.
The runtime NurelCode pins (${RUNTIME.version}) is installed privately under .nurel/runtime with
npm; a private runtime of another version (an earlier pin) is upgraded in place, and kept as it
was if the upgrade fails. Its file search (the glob and grep tools) runs ripgrep: rg on PATH, else
the pinned ripgrep ${RIPGREP.version} setup fetches into NurelCode's runtime cache, verified by its
sha256 (from the mirror NURELCODE_RIPGREP_MIRROR names, if set). Offline, setup still finishes and
says how to install ripgrep.
Node is required; Bun and Ollama are optional. Model servers and weights are not
installed or started.
`

// Main settings are applied to a fresh registry again when saving, so a long runtime
// install never overwrites changes saved meanwhile; a changed main is revalidated.
async function configureMain(configured, values) {
  if (values["main-kind"] && !["openai-compatible", "ollama", "openrouter"].includes(values["main-kind"]))
    throw new Error("--main-kind must be openai-compatible, ollama, or openrouter")
  if (configured.main === null) return mainEndpoint(configured, values)
  const main = resolveModel(configured, configured.main, false)
  if (values["main-kind"] && values["main-kind"] !== main.provider.kind) {
    if (main.provider.parallelSlots !== undefined)
      throw new Error("The main provider has llama.cpp slot routing. Select a separate provider with nurelcode model select before changing its kind.")
    main.provider.kind = values["main-kind"]
    if (main.provider.kind !== "openai-compatible") delete main.provider.contextSource
    if (main.provider.kind === "openrouter") {
      // The limits OpenRouter's catalogue lists for the model main ends on, at the server it ends on;
      // the plain default when the catalogue cannot be read or does not list it.
      const catalogued = await catalogModelFields({ kind: "openrouter", baseURL: values["main-url"] ? endpointURL(values["main-url"], "openrouter") : main.provider.baseURL }, values["main-model"] ?? main.model.id)
      main.provider.apiKeyEnv = "OPENROUTER_API_KEY"
      main.model.outputMode = "manual"
      main.model.output = catalogued?.output ?? 8192
      if (catalogued) Object.assign(main.model, { context: catalogued.context, contextMode: "manual", ...catalogued.effort ? { effort: catalogued.effort } : {}, catalog: catalogued.catalog })
    }
  }
  if (values["main-url"]) main.provider.baseURL = endpointURL(values["main-url"], main.provider.kind)
  if (values["main-key-env"]) main.provider.apiKeyEnv = values["main-key-env"]
  if (values["main-model"]) setMainModelID(configured, values["main-model"])
  if (values["main-context"]) {
    main.model.context = Number(values["main-context"])
    main.model.contextMode = "manual"
  }
  validateRegistry(configured)
  return configured
}

// Without a main model, --main-url names its server, as a provider with one model, main: the one
// --main-model names, or the one discovery finds there next.
async function mainEndpoint(configured, values) {
  if (!values["main-url"]) {
    const option = ["main-model", "main-kind", "main-context", "main-key-env"].find((key) => values[key] !== undefined)
    if (option) throw new Error(`--${option} needs --main-url URL: no main model server is set up yet`)
    return configured
  }
  const provider = serverProvider({ url: values["main-url"], kind: values["main-kind"], keyEnv: values["main-key-env"] })
  const added = addEndpoint(configured, { provider, models: [] })
  // An OpenRouter model's limits come from the catalogue, as catalog import saves them; the plain
  // defaults only when the catalogue cannot be read or does not list it.
  const catalogued = provider.kind === "openrouter" && values["main-model"] ? await catalogModelFields(provider, values["main-model"]) : undefined
  added.registry.providers[added.provider].models.main = { id: values["main-model"] ?? null, name: values["main-model"] ?? "Main model", tools: true,
    context: Number(values["main-context"] ?? catalogued?.context ?? 32768), ...(values["main-context"] || catalogued ? { contextMode: "manual" } : {}),
    ...(provider.kind === "openrouter" ? { output: catalogued?.output ?? 8192, outputMode: "manual" } : { outputMode: "server" }),
    ...(catalogued ? { ...catalogued.effort ? { effort: catalogued.effort } : {}, catalog: catalogued.catalog } : {}) }
  return validateRegistry({ ...added.registry, main: `${added.provider}/main` })
}

// Asks in the terminal for the main model's server and any servers for agents: first by looking for
// them on the local network if the user wants, then by URL. Each server is asked for its models as
// it is named, so a URL that does not answer is asked again; Enter skips. A pasted key is saved in
// NurelCode's key store (askKey) and only its variable's name reaches the registry. registry: the
// one setup started from, whose agents a gateway's team questions count.
async function askEndpoints(cli, registry) {
  const found = await askScan()
  if (found.length) {
    process.stdout.write(`\n${formatFound(found)}\n`)
    const typed = await ask(`Main model server [1-${found.length}, or Enter to type a URL]: `)
    const chosen = found[Number(typed) - 1]
    if (chosen) {
      const main = await askServer("Main model server URL (Enter to skip): ", true, cli, registry, chosen.url)
      const others = found.filter((item) => item !== chosen)
      const added = others.length && ["", "y", "yes"].includes((await ask(`Add the other ${others.length} server${others.length === 1 ? "" : "s"} for agents? [Y/n] `)).toLowerCase())
        ? (await others.reduce(async (list, item) => [...await list, await askServer("Server URL (Enter to skip): ", false, cli, registry, item.url)], Promise.resolve([]))).filter(Boolean) : []
      return [main, ...added].filter(Boolean)
    }
  }
  process.stdout.write(`
NurelCode needs a model server for its main model. For example:
  http://HOST:PORT/v1            llama.cpp, SGLang or vLLM
  http://127.0.0.1:11434/v1      Ollama on this machine
  https://openrouter.ai/api/v1   OpenRouter (needs an API key)
  http://HOST:8088               a nurel gateway (your key gives every model of its fleet)
`)
  const main = await askServer("Main model server URL (Enter to skip): ", true, cli, registry)
  if (!main) return []
  const more = async (added) => {
    const server = await askServer("Add another server for agents? (URL or Enter to skip): ", false, cli, registry)
    return server ? more([...added, server]) : added
  }
  return [main, ...await more([])]
}

// Offers to look for model servers on the local network (lan-scan.js): the machine's own /24 by
// default, or a range the user types. Returns what answered, or nothing.
async function askScan() {
  const suggested = localRanges()[0]
  const typed = (await ask(`Look for model servers on your network? Range${suggested ? ` (Enter for ${suggested})` : ""}, or "no": `)).trim()
  if (/^n(o)?$/i.test(typed) || (!typed && !suggested)) return []
  const hosts = await Promise.resolve().then(() => parseRange(typed || suggested)).catch((error) => error)
  if (hosts instanceof Error) {
    process.stdout.write(`${hosts.message}\n`)
    return askScan()
  }
  process.stdout.write(`Looking on ${hosts.length} address${hosts.length === 1 ? "" : "es"} (only model lists are read, nothing is sent to a model)…\n`)
  const found = await scanRange(hosts)
  if (!found.length) process.stdout.write("No model server answered in that range.\n")
  return found
}

// One server: its URL, the variable holding its key if it needs one, its models and, for main, the
// one to use. Returns what addEndpoint takes, or nothing when skipped. preset: a URL already chosen.
async function askServer(question, main, cli, registry, preset) {
  const url = preset ?? await ask(question)
  if (!url) return undefined
  const guessed = await Promise.resolve().then(() => serverProvider({ url })).catch((error) => error)
  if (guessed instanceof Error) {
    process.stdout.write(`${guessed.message}\n`)
    return askServer("Try another URL (Enter to skip): ", main, cli, registry)
  }
  const hello = await gatewayHello(guessed.baseURL)
  if (hello) {
    const answer = await askGateway(guessed, hello, main, registry).catch((error) => error)
    if (!(answer instanceof Error)) return answer
    process.stdout.write(`${answer.message}\n`)
    return askServer("Try another URL (Enter to skip): ", main, cli, registry)
  }
  const keyEnv = await askKey(guessed)
  if (keyEnv) await loadKeys([keyEnv])
  // Every keyed server's requests need it; OpenRouter lists its models without one, but answers
  // nothing without it.
  if (keyEnv && !process.env[keyEnv]
    && ["", "y", "yes"].includes((await ask(`${keyEnv} is not saved yet. Save it now (typed hidden)? [Y/n] `)).toLowerCase())) {
    await run(process.execPath, [cli, "key", "set", keyEnv]).catch(() => process.stdout.write(`${keyEnv} was not saved.\n`))
    await loadKeys([keyEnv])
  }
  process.stdout.write(`Asking ${guessed.baseURL} for its models…\n`)
  const read = await readEndpoint({ url, kind: guessed.kind, keyEnv }).catch((error) => error)
  if (read instanceof Error) {
    process.stdout.write(`${read.message}\n`)
    // A URL without a port (http://192.168.1.40/v1) usually means one was left out: the host is
    // tried on the ports model servers listen on, and what answers is offered.
    const parsed = new URL(guessed.baseURL)
    if (!preset && parsed.protocol === "http:" && !/:\d+$/.test(new URL(url.includes("://") ? url : `http://${url}`).host)) {
      process.stdout.write(`Trying the usual model server ports on ${parsed.hostname}…\n`)
      const found = await scanRange([parsed.hostname])
      if (found.length) {
        process.stdout.write(`${formatFound(found)}\n`)
        const picked = found[Number(await ask(`Use [1-${found.length}, or Enter to type another URL]: `)) - 1]
        if (picked) return askServer(question, main, cli, registry, picked.url)
      }
    }
    return askServer("Try another URL (Enter to skip): ", main, cli, registry)
  }
  if (read.provider.kind === "openrouter") {
    const model = await askCatalogModel(read.models)
    return model && { provider: read.provider, models: [model], main: main ? model.id : undefined }
  }
  if (!main) {
    process.stdout.write(`Found ${read.models.length} model${read.models.length === 1 ? "" : "s"}: ${read.models.map((model) => model.id).join(", ")}\n`)
    return { provider: read.provider, models: read.models }
  }
  const chosen = read.models.length === 1 ? read.models[0] : await pickModel(read.models)
  process.stdout.write(`Main model: ${chosen.id}\n`)
  return { provider: read.provider, models: read.models, main: chosen.id }
}

// A nurel gateway (src/nurel-connect.js): the person's key, pasted hidden and saved in the key store
// as NUREL_CONNECT_KEY (a second gateway's under its own name: connect-command.js gatewayKeyName),
// what its connect document offers that key, and for main its @main role and
// the team's counts: how many coders on @coder and code reviewers on @reviewer (src/setup-team.js;
// applied with withTeam).
async function askGateway(guessed, hello, main, registry) {
  process.stdout.write(`${gatewayRoot(guessed.baseURL)} is a nurel gateway (${hello.gateway.name ?? hello.gateway.id}): your key gives every model of its fleet.\n`)
  // A key of its own per gateway, and a known gateway's id at another address only once the user confirms it moved (as connect does).
  const providers = registry?.providers ?? {}
  const gateway = { kind: "nurel", baseURL: `${gatewayRoot(guessed.baseURL)}/v1`, gateway: hello.gateway }
  const same = activeProviders(registry, gateway)
  const provider = { kind: "nurel", baseURL: `${gatewayRoot(guessed.baseURL)}/v1`, apiKeyEnv: providers[same[0]]?.apiKeyEnv ?? gatewayKeyName({ ...registry?.disabledProviders, ...providers }, hello.gateway.id),
    timeoutMs: 1800000, gateway: { id: hello.gateway.id, name: hello.gateway.name ?? hello.gateway.id } }
  await confirmMove(provider, same.map((id) => providers[id].baseURL), {}, { ask })
  const doc = await keyedDocument(provider)
  const roles = Object.fromEntries(connectModels(doc).filter((entry) => entry.model.gateway.role).map((entry) => [entry.model.gateway.role, entry.model]))
  process.stdout.write(`Roles: ${Object.values(roles).map((model) => `${model.id} → ${model.gateway.serves ?? "nothing ready"}`).join(", ")}\n`)
  if (!main) return { provider, doc, models: [] }
  if (!roles.main?.tools) throw new Error(`${provider.gateway.name} offers your key no @main role with tool calling, which NurelCode's main model needs`)
  process.stdout.write(`Main model: @main\n`)
  return { provider, doc, models: [], main: "@main", team: await chooseTeam({ registry, roles, ask }) }
}

// The key a server needs: pasted (typed hidden) and saved in NurelCode's key store under a name made
// from the server's host, or the name of a variable that already holds it; Enter for none. Returns
// the variable's name. The value is never echoed, logged or written to the registry.
async function askKey(guessed) {
  const question = `API key, if the server needs one: paste it (hidden) or a variable name (Enter for ${guessed.apiKeyEnv ?? "none"}): `
  const typed = (process.stdin.isTTY ? await secretInput(question) : await ask(question)).trim()
  if (!typed) return guessed.apiKeyEnv
  if (/^[A-Z_][A-Z0-9_]{0,63}$/.test(typed)) return typed
  const suggested = keyName(guessed)
  const named = (await ask(`Save the key as ${suggested}? Enter to accept, or type another name: `)).trim() || suggested
  if (!KEY_NAME.test(named)) {
    process.stdout.write(`${named} is not a variable name; use letters, digits and _.\n`)
    return askKey(guessed)
  }
  const store = keyStore()
  await store.set(named, typed)
  process.env[named] = typed
  process.stdout.write(`Saved ${named} in ${store.where}.\n`)
  return named
}

// API key variable names follow the provider identifier.
function keyName(guessed) {
  if (guessed.kind === "openrouter") return "OPENROUTER_API_KEY"
  const host = new URL(guessed.baseURL).hostname
  const label = /^\d+\.\d+\.\d+\.\d+$/.test(host) ? `HOST${host.split(".").at(-1)}` : host.split(".")[0].toUpperCase().replace(/[^A-Z0-9]/g, "_")
  return `NUREL_${label}_API_KEY`
}

async function pickModel(models) {
  process.stdout.write(models.map((model, index) => `  ${index + 1}) ${model.id}\n`).join(""))
  const typed = await ask("Main model [1]: ")
  const chosen = typed === "" ? models[0] : models[Number(typed) - 1] ?? models.find((model) => model.id === typed)
  if (chosen) return chosen
  process.stdout.write(`Type a number from 1 to ${models.length}, or a model's id.\n`)
  return pickModel(models)
}

async function askCatalogModel(models) {
  const id = await ask("OpenRouter model ID (nurelcode catalog openrouter --tools lists them; Enter to skip): ")
  if (!id) return undefined
  const model = models.find((item) => item.id === id)
  if (model) return model
  process.stdout.write(`OpenRouter lists no tool-calling model ${id}.\n`)
  return askCatalogModel(models)
}

// The short command beside nurelcode (src/shortcut.js): the one --short names ("no" or "-" for none),
// else the one chosen before, else a terminal is asked once. A short command chosen before that
// became another program's is left out and, at a terminal, asked again. Without a terminal nothing
// is added. Returns its name, "-" for none, or undefined when nobody chose.
async function chooseShort(given, recorded, directory, terminal) {
  if (given !== undefined) {
    if (/^(no?|-)$/i.test(given)) return "-"
    const problem = await shortProblem(given, { directory })
    if (problem) throw new Error(`--short ${given}: ${problem}`)
    return given
  }
  if (recorded === "-") return "-"
  const problem = recorded && await shortProblem(recorded, { directory })
  if (recorded && !problem) return recorded
  if (problem) process.stderr.write(`Your short command ${recorded} is left out: ${problem}\n`)
  return terminal ? askShort(directory) : undefined
}

async function askShort(directory) {
  const suggested = await freeShort({ directory })
  const typed = (await ask(`Add a short command for NurelCode? [${suggested ?? "no"}] (another name, or "no"): `)).toLowerCase()
  const name = typed || suggested || "-"
  if (/^(no?|-)$/.test(name)) return "-"
  const problem = await shortProblem(name, { directory })
  if (!problem) return name
  process.stdout.write(`${problem}\n`)
  return askShort(directory)
}

// One answer per interface, so a key set run in between has the terminal to itself. Ctrl-C ends setup.
async function ask(question) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  terminal.once("SIGINT", () => {
    process.stdout.write("\n")
    process.exit(130)
  })
  return (await terminal.question(question).catch(() => "").finally(() => terminal.close())).trim()
}

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: "boolean", short: "h" }, "bin-dir": { type: "string" },
    "no-shell": { type: "boolean" }, "shell-file": { type: "string" },
    "skip-probe": { type: "boolean" }, "no-install": { type: "boolean" }, runtime: { type: "string" }, opencode: { type: "string" },
    "main-url": { type: "string" }, "main-model": { type: "string" }, "main-kind": { type: "string" }, "main-key-env": { type: "string" },
    registry: { type: "string" }, short: { type: "string" },
    "main-context": { type: "string" },
  } })
  if (values.help) { process.stdout.write(usage); return }
  const { platformRefusal, wslNotice } = await import("./supported-platform.js")
  const refusal = platformRefusal()
  if (refusal) throw new Error(refusal)
  process.stderr.write(wslNotice(root))
  if (Number(process.versions.node.split(".")[0]) < 22) throw new Error("Node.js 22+ is required; run ./install to set it up")
  const filename = path.resolve(values.registry ?? process.env.NURELCODE_REGISTRY ?? path.join(root, ".nurel", "workflow.json"))
  const existing = await access(filename).then(() => true, () => false)
  const configured = await configureMain(existing ? await loadRegistry(filename) : await newRegistry(), values)
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url))
  // Setup's questions come before the long runtime install, and only at a terminal: a script or CI
  // is never asked.
  const terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY && !process.env.CI)
  // A folder of the user's already on PATH makes the command work in this very terminal;
  // otherwise ~/.local/bin is added to the shell's startup file for new terminals.
  const searched = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((item) => path.resolve(item))
  const directory = path.resolve(values["bin-dir"] ?? [path.join(homedir(), ".local", "bin"), path.join(homedir(), "bin")].find((item) => searched.includes(item)) ?? path.join(homedir(), ".local", "bin"))
  const shortcut = path.join(directory, "nurelcode")
  const recorded = readLauncher(await readFile(shortcut, "utf8").catch(() => ""))?.short
  const short = await chooseShort(values.short, recorded, directory, terminal)
  // A setup without a main server its user named asks for one, and for servers for agents.
  const answers = !values["skip-probe"] && !values["main-url"] && terminal && unnamedMain(configured)
    ? await askEndpoints(cli, configured) : []
  // A gateway's answer brings the team's counts on its roles as well.
  const served = (registry) => answers.reduce(async (current, answer) => {
    const added = addEndpoint(await current, answer)
    return answer.team ? (await withTeam(added.registry, added.provider, answer.team)).registry : added.registry
  }, Promise.resolve(registry))
  // The council is chosen with the team, before the long install, on the models the servers
  // named serve that the team leaves (src/council-defaults.js); the summary at the end shows it.
  const preview = await served(configured)
  const seats = answers.length > 0 && preview.main && preview.council === undefined ? await chooseCouncil({ registry: preview, picks: await proposeCouncil(preview), ask }) : undefined
  const answered = async (registry) => {
    const next = await served(registry)
    return seats && next.council === undefined ? withProposedCouncil(next, seats) : next
  }
  // The answers are saved before the long runtime install, so one that fails (npm offline) loses
  // none of them: setup run again starts from the registry they made.
  if (!existing) {
    await mkdir(path.dirname(filename), { recursive: true })
    await writeFile(filename, `${JSON.stringify(await answered(configured), null, 2)}\n`, { flag: "wx", mode: 0o600 })
    process.stdout.write(`Created ${filename}\n`)
  } else if (answers.length) {
    // Setup sets the defaults; a project with its own main keeps it, and is named.
    const saved = { backup: undefined, before: await loadRegistry(filename) }
    const updated = await updateRegistry(filename, async (current) => {
      const next = await answered(current)
      saved.backup = await backupRegistry(filename, "setup")
      return next
    }, { machine: true })
    const kept = keptChoices(saved.before, updated)
    process.stdout.write(`Saved your model servers in ${filename}\n${kept ? `${kept}\n` : ""}Backup of the previous registry: ${saved.backup}\n`)
  } else if (["main-url", "main-model", "main-kind", "main-context", "main-key-env"].some((key) => values[key] !== undefined)) {
    const before = await loadRegistry(filename)
    const kept = keptChoices(before, await updateRegistry(filename, (current) => configureMain(current, values), { machine: true }))
    process.stdout.write(`Updated main settings in ${filename}\n${kept ? `${kept}\n` : ""}`)
  } else process.stdout.write(`Preserved ${filename}\n`)
  // The private runtime is always used unless another is named: a different version that
  // happens to be on PATH is never picked up silently. Setup brings it to the pin, so updating the
  // checkout and running setup leaves NurelCode on its pinned runtime.
  const chosen = values.runtime ?? values.opencode
  const executable = chosen && await locate(chosen)
  if (chosen && !executable) throw new Error(`Runtime executable not found: ${chosen}`)
  if (!chosen && values["no-install"] && !await locate(privateBinary())) throw new Error("The private runtime is not installed. Provide --runtime PATH or re-run without --no-install to install it.")
  const failed = !chosen && !values["no-install"] ? await pinRuntime({ log: (line) => process.stdout.write(`${line}\n`) }).then(() => undefined, (error) => error) : undefined
  const selected = executable || privateBinary()
  // The runtime as the user knows it: the one they named, or NurelCode's private copy by its folder.
  const version = await readRuntimeVersion(selected).catch((error) => { throw new Error(failed ? `The runtime could not be installed: ${failed.message}`
    : `${executable ? `Runtime ${executable}` : `NurelCode's runtime in ${PRIVATE_RUNTIME}`} does not run: ${error.message}`, { cause: failed ?? error }) })
  process.stdout.write(executable ? `Runtime ${version}: ${executable}\n` : `Runtime ${version} ready in ${PRIVATE_RUNTIME}\n`)
  // An upgrade that failed kept the runtime that was installed; setup goes on with it.
  const notice = failed ? `The runtime upgrade to ${RUNTIME.version} failed (${failed.message}); runtime ${version} stays installed and NurelCode still runs on it. Re-running setup tries again.` : runtimeNotice(version, selected)
  if (notice) process.stderr.write(`Warning: ${notice}\n`)
  // The runtime's file search runs ripgrep, which it would download on first use: setup places the
  // pinned build, unless told to download nothing; then only a missing one is mentioned.
  const ripgrep = values["no-install"] ? await inspectRipgrep() : await provideRipgrep()
  const searchReady = ["path", "pinned", "placed"].includes(ripgrep.state)
  if (!searchReady || !values["no-install"]) (searchReady ? process.stdout : process.stderr).write(`${ripgrepNotice(ripgrep)}\n`)
  const visible = searched.includes(directory)
  await mkdir(directory, { recursive: true })
  await writeLaunchers(shortcut, { runtime: selected, registry: filename, node: process.execPath, entry: fileURLToPath(new URL("./entry.js", import.meta.url)), short }, recorded)
  // ./install opens a shell with this folder on PATH, whatever startup files that shell reads.
  if (process.env.NURELCODE_INSTALL_REPORT) await writeFile(process.env.NURELCODE_INSTALL_REPORT, `${directory}\n`)
  const discovery = !visible ? await configurePath(directory, values) : undefined
  const notes = [`NurelCode ${discovery?.warning ? "installed" : "is ready"}: ${shortcut}${short && short !== "-" ? `, and as ${short} (${path.join(directory, short)})` : ""}`]
  if (discovery) notes.push(discovery.warning ?? discovery.message)
  // Image, vision, video and image-to-3D models are plugins: nurelcode plugin and /plugins add them,
  // the same way the agent manager's Add a helper does.
  if (!discovery?.warning) notes.push("Run nurelcode in your project folder; it works in the folder you start it from.\nTry: nurelcode help\n     nurelcode agents\n     nurelcode plugin list   (the browser, Blender, Godot, and image, vision, video and image-to-3D models; /plugins in the app)")
  if (process.platform === "linux" && (await import("./wsl-desktop.js")).localWSL()) {
    const { desktop } = await import("./desktop.js")
    notes.push(await desktop("show", undefined, root).catch(() => "Run nurelcode desktop show in your WSL terminal to check Windows integration."))
  }
  // The next steps come last, after the checks' output, where they are seen.
  const ready = () => process.stdout.write(`\n${notes.join("\n")}\n`)
  await run(process.execPath, [cli, "--registry", filename, "list"])
  const registry = await withMainRole(filename, await loadRegistry(filename))
  // The team as the first launch's Mission control shows it, before the next steps.
  if (!unnamedMain(registry)) notes.unshift(teamSummary(registry).trimEnd())
  // Without a server its user named there is nothing to check, and nothing to fail on.
  if (unnamedMain(registry)) {
    process.stdout.write(`\n${NO_MAIN}\n`)
    ready()
    return
  }
  const selectedMain = resolveModel(registry, registry.main, false)
  if (values["skip-probe"]) {
    process.stdout.write(`Server checks skipped.${!selectedMain.model.id || (values["main-url"] && !values["main-model"]) ? ` Select the main model with: nurelcode discover ${selectedMain.providerID} --select-main` : ""}\nFinish with nurelcode doctor --probe. Re-run ./setup.sh to resume automatic checks.\n`)
    ready()
    return
  }
  // The servers' checks print what they find, and one that fails never ends setup: NurelCode launches on
  // what answers, as a launch never stops on a server, and says why in its launch notes.
  const discovering = !selectedMain.model.id || (values["main-url"] && !values["main-model"])
  if (discovering) process.stdout.write(`Discovering the main model at ${selectedMain.provider.baseURL}…\n`)
  const found = !discovering || await run(process.execPath, [cli, "--registry", filename, "discover", selectedMain.providerID, "--select-main"]).then(() => true, () => false)
  if (!found) {
    const inventoryURL = selectedMain.provider.kind === "ollama" ? `${selectedMain.provider.baseURL.replace(/\/v1\/?$/, "")}/api/tags` : `${selectedMain.provider.baseURL.replace(/\/$/, "")}/models`
    process.stdout.write(`Main model discovery did not finish (above). Check ${inventoryURL}: nurelcode in a terminal then sets the main model up, or re-run setup with --main-url URL, adding --main-model MODEL_ID when the server lists several.\n`)
    ready()
    return
  }
  const checked = await run(process.execPath, [cli, "--registry", filename, "doctor", "--probe", "--runtime", selected]).then(() => true, () => false)
  // Like the checks, these last steps come after everything is installed: one that fails is said,
  // with what to do, and never makes setup itself fail.
  const saved = await run(process.execPath, [cli, "--registry", filename, "context", "--save"]).then(() => true, () => {
    process.stderr.write("The context limits were not saved (above); a launch reads them again, and nurelcode context --save keeps them.\n")
    return false
  })
  const loads = await run(process.execPath, [cli, "--registry", filename, "run", "--skip-checks", "--runtime", selected, "--", "debug", "config"], path.join(path.dirname(filename), "setup-runtime-check.log"))
    .then(() => true, (error) => {
      process.stderr.write(`${error.message}\n`)
      return false
    })
  process.stdout.write(checked && saved && loads ? "Setup, model checks and runtime configuration loading passed.\n"
    : !checked ? "The model checks found problems (above). NurelCode still launches: what cannot serve is in its launch notes, and nurelcode doctor --probe checks again once the servers answer.\n"
      : "Setup finished; a last step found a problem (above).\n")
  ready()
}

async function configurePath(directory, values) {
  const shell = path.basename(process.env.SHELL ?? "sh")
  const explicit = values["shell-file"]
  const fish = explicit ? explicit.endsWith(".fish") : shell === "fish"
  const escaped = fish ? `'${directory.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'` : quote(directory)
  const now = fish ? `fish_add_path --append ${escaped}` : `export PATH=${escaped}:"$PATH"`
  if (values["no-shell"]) return { message: `Add ${directory} to your PATH with: ${now}` }
  if (fish && !explicit) {
    // Only Fish should edit its universal variables. A separate process checks
    // persistence, including setups whose config resets fish_user_paths.
    const runFish = (script) => promisify(execFile)(process.env.SHELL, ["-c", script, directory], { timeout: 5000 })
    const verified = await runFish('fish_add_path --universal --append "$argv[1]"; or contains -- "$argv[1]" $PATH')
      .then(() => runFish('test (command -s nurelcode) = "$argv[1]/nurelcode"'))
      .then(() => true, () => false)
    return verified ? { message: "Verified nurelcode in a new Fish shell." }
      : { warning: `Could not verify the Fish PATH. Run ${escaped}/nurelcode directly or try:\n  ${now}` }
  }

  const files = [explicit ?? (shell === "zsh" ? path.join(process.env.ZDOTDIR || homedir(), ".zshrc") : path.join(homedir(), ".profile"))]
  if (!explicit && shell === "bash") {
    // Bash stops at the first readable login file. Creating a higher-priority
    // one would silently hide the user's existing startup settings.
    const login = [".bash_profile", ".bash_login", ".profile"].map((name) => path.join(homedir(), name))
    const existing = await Promise.all(login.map((file) => access(file).then(() => true, () => false)))
    files[0] = login[existing.indexOf(true)] ?? login[process.platform === "darwin" ? 0 : 2]
    files.push(path.join(homedir(), ".bashrc"))
  }
  const entry = fish ? `fish_add_path --global --append ${escaped}`
    : `case ":$PATH:" in\n  *:${escaped}:*) ;;\n  *) ${now} ;;\nesac`
  const block = `# >>> nurelcode PATH >>>\n${entry}\n# <<< nurelcode PATH <<<`
  for (const file of files) {
    const text = await readFile(file, "utf8").catch((error) => { if (error.code !== "ENOENT") throw error; return "" })
    const cleaned = text.replace(/(?:\n)?# >>> nurelcode PATH >>>\n[\s\S]*?# <<< nurelcode PATH <<<\n?/g, "")
    const updated = `${cleaned}${cleaned && !cleaned.endsWith("\n") ? "\n" : ""}${cleaned ? "\n" : ""}${block}\n`
    if (updated === text) continue
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, updated)
  }
  return { message: `New terminals find it (PATH entry in ${files.join(" and ")}). For this terminal, run:\n  ${now}` }
}

function quote(text) { return `'${text.replaceAll("'", "'\\''")}'` }

// Runs one of NurelCode's own commands with the terminal. `quiet`: a file that keeps its error
// output instead, which may come from the runtime: a failure names the file, never prints it.
function run(command, args, quiet) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, env: privateEnvironment(), stdio: quiet ? ["ignore", "ignore", "pipe"] : "inherit" })
    const errors = []
    child.stderr?.on("data", (chunk) => errors.push(chunk))
    child.once("error", reject)
    child.once("close", (code) => {
      if (code === 0) return resolve()
      const kept = "The shortcut and registry already created are kept."
      if (!quiet) return reject(new Error(`${path.basename(command)} exited ${code}. ${kept} For server issues, check the URL and run nurelcode doctor --probe.`))
      void writeFile(quiet, Buffer.concat(errors), { mode: 0o600 }).then(() => `its output is in ${quiet}`, () => "its output could not be kept")
        .then((where) => reject(new Error(`The runtime could not load NurelCode's configuration (exit ${code}); ${where}. ${kept} Re-run ./setup.sh once it is fixed.`)))
    })
  })
}

main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1 })

// Run again with main pinned to a gateway model that cannot serve now (the gateway took it down),
// setup offers @main at a terminal, which the gateway answers with whatever runs. Returns the
// registry as saved.
async function withMainRole(filename, registry) {
  const selected = !unnamedMain(registry) && process.stdin.isTTY && process.stdout.isTTY ? resolveModel(registry, registry.main, false) : undefined
  if (selected?.provider.kind !== "nurel" || selected.model.gateway?.role) return registry
  const role = Object.keys(selected.provider.models).find((alias) => selected.provider.models[alias].gateway?.role === "main")
  const problem = role && pinnedMainProblem(registry, await keyedDocument(selected.provider).catch(() => undefined))
  if (!problem || !/^(y|yes)?$/i.test(await ask(`Main is on ${registry.main}: ${problem}. Make @main the main model, so Nurel Connect picks what runs? [Y/n] `))) return registry
  const updated = await updateRegistry(filename, (current) => selectModel(current, `${selected.providerID}/${role}`), { machine: true })
  const kept = keptChoices(registry, updated)
  process.stdout.write(`Main model: ${updated.main} (@main), the default for every project without a choice of its own\n${kept ? `${kept}\n` : ""}`)
  return updated
}
