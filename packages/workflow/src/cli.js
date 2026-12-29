#!/usr/bin/env node
import { parseArgs } from "node:util"
import { write } from "node:fs"
import { access, readFile, mkdir, mkdtemp, realpath, stat, writeFile, rm } from "node:fs/promises"
import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { modelStrengths, choiceWording, keptChoices, projectChoices, loadRegistry, updateRegistry, resolveModel, restoreRegistry, routingOptions, setMainModelID, slotConflicts, backupRegistry, NO_MAIN, REGISTRY_BACKUP_VARIABLE } from "./registry.js"
import { buildConfig, keyNotes, onboardingConfig } from "./config.js"
import { ALLOW_ALL_NOTICE, ALLOW_ALL_VARIABLE, SKIP_NOTICE } from "./allow-all.js"
import { LIVE_VARIABLE, requestReload } from "./live-config.js"
import { createRegistry, needsMain, newRegistry } from "./endpoint-setup.js"
import { councilWarnings } from "./council-config.js"
import { discover, doctor, waitForLoading } from "./endpoints.js"
import { syncContext, cachedContexts, saveContexts } from "./context.js"
import { prepareTui } from "./tui-config.js"
import { privateEnvironment } from "./privacy.js"
import { agentRole, TEAM_DEFAULTS, teamReport, updateTeam } from "./team-config.js"
import { machineReport, updateMachine } from "./machine-config.js"
import { configureSlots, placeAgent } from "./slots.js"
import { effortReport, recordEffort, updateEffort, verifyEffort } from "./effort.js"
import { recordVision, setVision, visionReport } from "./vision.js"
import { recordDialect, recordReasoning, recordThinking } from "./output-budget.js"
import { generationReport, updateGeneration } from "./generation.js"
import { compactionReport, sessionPrefixWarning, updateCompaction } from "./compaction.js"
import { keyReady, loadKeys, registryKeyNames, secretInput } from "./keys.js"
import { ALLOW_OLDER_VARIABLE, PRIVATE_RUNTIME, namedRuntime, requireRuntimeLaunch, runtimeExecutable, runtimeNotice, runtimeVersion, withRuntimeLaunch } from "./runtime.js"
import { CAPABILITIES, RUNTIME, cli, pluginModules, refusals, runtimeEnv, runtimeSettings, useRuntime } from "./engine/index.js"
import { RUN_OUTCOME_VARIABLE } from "./cut-off.js"
import { claimSlots } from "./lease.js"
import { RELAUNCH_VARIABLE, forwardSignals, exitCode, terminalRestore } from "./signals.js"
import { ANCHORS_VARIABLE, processStarted } from "./processes.js"
import { RUNTIME_LOG_VARIABLE, closeRuntimeLog, openRuntimeLog } from "./runtime-log.js"
import { beginStartup, releaseStartup, startupMark, startupStep } from "./startup.js"
import { timedFetch } from "./timeout-signal.js"
import { HOST_VARIABLE, hostServer, publishHost, unpublishHost, watchHostRecord } from "./host.js"
import { nurelFolders } from "./folders.js"
import { GATEWAY_OPTIONS, PARSE_OPTIONS, checkCommand, machineCommand, removedCommand } from "./cli-commands.js"
import { findProject } from "./project-root.js"

// Themes need no registry, like version: only their folders and the saved choice.
async function themeCommand([target, name, extra], workspace) {
  const { loadDesigns } = await import("./design.js")
  const { checkCustomTheme, loadThemes, pickTheme, readThemeChoice, themeOptions, writeThemeChoice, yourThemeFolders } = await import("./theme.js")
  const { oneLine } = await import("./ui/cells.js")
  if (target === "check") {
    if (!name) throw new Error("Use theme check FILE")
    const { designs } = await loadDesigns(fileURLToPath(new URL("../designs", import.meta.url)))
    const problems = await readFile(name, "utf8").then((text) => checkCustomTheme(JSON.parse(text), designs), (error) => [`cannot read: ${error.message}`])
      .catch((error) => [`invalid JSON: ${error.message}`])
    process.stdout.write(problems.length ? problems.map((problem) => `${oneLine(name)}: ${oneLine(problem)}\n`).join("") : `${oneLine(name)}: ok\n`)
    if (problems.length) process.exitCode = 1
    return
  }
  // The theme choice and your themes live in NurelCode's config folder.
  const folder = nurelFolders().config
  const saved = readThemeChoice(folder)
  if (target === "font") {
    const { glyphChoice, glyphTier, glyphReport } = await import("./font-tier.js")
    process.stdout.write(glyphReport(await glyphTier(glyphChoice(saved?.glyphs))))
    return
  }
  if (!["list", "set", "test", "glyphs"].includes(target))
    throw new Error("Use theme list, theme set THEME, theme glyphs [auto|full|box|basic|ascii|list], theme font, theme test [THEME] or theme check FILE")
  const { themes, problems: found } = await loadThemes({ userDirs: yourThemeFolders(folder, workspace) })
  // A saved theme that is not available here falls back as the TUI does.
  const current = pickTheme(saved?.theme, themes)
  if (target === "test") {
    if (name && !themes.has(name)) throw new Error(`Unknown theme: ${name}; nurelcode theme list shows them all`)
    const { designGlyphs, measureGlyphs, fontReport } = await import("./font-check.js")
    // Every theme's glyphs are measured, so the report can name the themes that line up.
    const widths = await measureGlyphs([...new Set([...themes.values()].flatMap((theme) => designGlyphs(theme.design).flatMap(([, glyphs]) => glyphs)))])
    process.stdout.write(fontReport(themes, name ?? current.name, widths))
    return
  }
  if (target === "glyphs") {
    await glyphsCommand(name, { current, saved: saved?.glyphs ?? "auto", folder, writeThemeChoice })
    return
  }
  if (target === "set") {
    if (!name || !themes.has(name)) throw new Error(`${name ? `Unknown theme: ${name}` : "Use theme set THEME"}; nurelcode theme list shows them all`)
    if (extra !== undefined) throw new Error("Use theme set THEME: each theme brings its own design")
    await writeThemeChoice(folder, { theme: name })
    process.stdout.write(`Theme ${themes.get(name).label} selected; open nurelcode or restart it to see it.\n`)
    return
  }
  const options = themeOptions(themes)
  const width = (key) => Math.max(...options.map((option) => option[key].length))
  process.stdout.write(options.map((option, i) => `${option.category !== options[i - 1]?.category ? `${option.category}\n` : ""}${option.value === current.name ? "* " : "  "}${option.value.padEnd(width("value"))}  ${option.description ? `${option.title.padEnd(width("title"))}  ${option.description}` : option.title}\n`).join(""))
  process.stdout.write(`\nIn use: ${current.label}. nurelcode theme set THEME chooses another.\n${found.map((problem) => `problem: ${problem.file}: ${problem.message}\n`).join("")}`)
}

// nurelcode theme glyphs: the glyph tier NurelCode draws in (src/ui/glyph-tiers.js). auto measures
// the terminal's font (src/font-tier.js); a tier is saved with the theme choice.
async function glyphsCommand(value, { current, saved, folder, writeThemeChoice }) {
  const { TIERS, TIER_LABELS, tierMissing } = await import("./ui/glyph-tiers.js")
  const { glyphChoice, glyphTier } = await import("./font-tier.js")
  const auto = await glyphTier("auto")
  const font = auto.font?.family ?? auto.font?.font
  const here = `${auto.tier} here${font ? ` (${font})` : ""}`
  const views = {
    list: () => {
      const covered = (tier) => !auto.measured ? "" : tierMissing(auto.measured, tier).length ? `lacks ${tierMissing(auto.measured, tier).length} here` : "covered here"
      return [`${saved === "auto" ? "* " : "  "}${"auto".padEnd(6)} Measure the terminal's font: ${here}`,
        ...TIERS.map((tier) => `${saved === tier ? "* " : "  "}${tier.padEnd(6)} ${TIER_LABELS[tier].padEnd(46)} ${covered(tier)}`.trimEnd())].join("\n") + "\n"
    },
    show: () => `Glyphs: ${saved}${saved === "auto" ? `, drawing ${here}` : ` (auto would draw ${here})`}. nurelcode theme font shows what the font covers.\n`
      + (glyphChoice(saved) === saved ? "" : `NURELCODE_GLYPHS=${process.env.NURELCODE_GLYPHS} chooses ${glyphChoice(saved)} for this terminal's sessions instead.\n`),
  }
  if (value === "auto" || TIERS.includes(value)) {
    await writeThemeChoice(folder, { glyphs: value, current: current.name })
    process.stdout.write(`Glyphs set to ${value === "auto" ? `auto, which draws ${here}` : value}; open nurelcode or restart it to see it.\n`)
    return
  }
  if (value !== undefined && !Object.hasOwn(views, value)) throw new Error(`Use theme glyphs ${["auto", ...TIERS].join("|")}, theme glyphs list or theme glyphs show`)
  process.stdout.write(views[value ?? "show"]())
}

// nurelcode plugin: list the NurelCode plugins, show one's status (with its check), add or remove
// one (src/plugins/catalog.js). An install runs once; a rerun says it is there. A model-backed plugin
// reads the registry (filename) and its add sets the registry's helper (--model), as /plugins and the
// agent manager do.
async function pluginCommand([target, id, extra], values, filename, workspace) {
  const { addPlugin, describePlugin, pluginDefinition, pluginHealth, pluginState, pluginStates, removePlugin } = await import("./plugins/catalog.js")
  if (target === undefined || target === "list") {
    if (id !== undefined) throw new Error("Use plugin list, plugin status [NAME], plugin add NAME or plugin remove NAME")
    const plugins = await pluginStates(await pluginContext(filename, workspace))
    const width = Math.max(...plugins.map((plugin) => plugin.id.length))
    return process.stdout.write(`${plugins.map((plugin) => `${plugin.id.padEnd(width)}  ${plugin.label.padEnd(13)}  ${plugin.description}`).join("\n")}\n\nnurelcode plugin status NAME shows one with its check; nurelcode plugin add NAME installs one, or sets the model it runs on.\n`)
  }
  if (!["status", "add", "remove"].includes(target) || extra !== undefined || target !== "status" && id === undefined)
    throw new Error("Use plugin list, plugin status [NAME], plugin add NAME or plugin remove NAME")
  if (values.native && values.container) throw new Error("Choose --native or --container")
  if ((values.native || values.container) && (target !== "add" || id !== "browser")) throw new Error("--native and --container apply to plugin add browser")
  if (values.model !== undefined && (target !== "add" || !["image", "vision"].includes(id))) throw new Error("--model applies to plugin add image and plugin add vision")
  const context = await pluginContext(filename, workspace)
  if (target === "status") {
    const plugins = id === undefined ? await pluginStates(context) : [await pluginState(id, context)]
    // The check, slower than the state, runs for one named plugin that is ready.
    const checked = await Promise.all(plugins.map((plugin) => id !== undefined && plugin.state === "ready" ? pluginHealth(plugin.id, context) : undefined))
    return process.stdout.write(`${plugins.map((plugin, index) => describePlugin(plugin, checked[index])).join("\n\n")}\n`)
  }
  if (target === "remove") {
    const removed = await removePlugin(id, context)
    if (pluginDefinition(id).needs.install) return process.stdout.write(removed ? `Removed the ${id} plugin's install (${removed}). NurelCode takes it up at its next start or reload.\n` : `The ${id} plugin had nothing installed.\n`)
    const now = await pluginState(id, context)
    return process.stdout.write(`${removed ? `Removed the ${id} plugin: ${removed}.` : `The ${id} plugin has no helper of NurelCode's to remove.`} Now: ${now.label}. ${now.detail.split("\n")[0]}\nA running NurelCode takes it up at its next reload.\n`)
  }
  const controller = new AbortController()
  process.once("SIGINT", () => controller.abort())
  const added = await addPlugin(id, { ...context, model: values.model, method: values.native ? "native" : values.container ? "container" : undefined, signal: controller.signal, progress: (text) => process.stderr.write(`${text}\n`) })
  process.stdout.write(`${added?.already ? `${pluginDefinition(id).needs.install ? "Already installed" : "Already set up"}.\n` : ""}${describePlugin(await pluginState(id, context))}\nA running NurelCode takes it up at its next reload; a new launch has it at once.\n`)
}

// What a model-backed plugin reads: the registry, and the keys its servers and gateways take. A
// machine without a registry yet has none; its plugins say so.
// workspace: the project whose choices (main's model, its helpers) back the plugins it reads.
async function pluginContext(filename, workspace) {
  const registry = await readFile(filename, "utf8").then(JSON.parse).catch(() => undefined)
  if (registry) await loadKeys(registryKeyNames(registry))
  return { registry: filename, workspace }
}

// Keys need no registry to save or remove; list reads which variables the registry uses. A removal
// is confirmed first (src/confirm.js): at a terminal, else with --yes.
async function keyCommand([target, name], filename, yes) {
  const { keyStore, KEY_NAME } = await import("./keys.js")
  const store = keyStore()
  if (target === "list") {
    // Read directly: a registry that does not validate yet still names its keys.
    const text = await readFile(filename, "utf8").catch((error) => { if (error.code !== "ENOENT") throw error })
    if (text === undefined) return process.stdout.write("No NurelCode settings here yet, so no provider reads a key: nurelcode connect URL or nurelcode endpoint add URL sets one up.\n")
    const names = registryKeyNames(JSON.parse(text))
    if (!names.length) return process.stdout.write("No configured provider reads a key from the environment.\n")
    for (const key of names) {
      const saved = process.env[key] ? undefined : await store.get(key).catch(() => undefined)
      process.stdout.write(`${key}  ${process.env[key] ? "set in this shell" : saved ? `saved in ${store.where}` : saved === "" ? `saved empty in ${store.where}: run nurelcode key set ${key} again` : `missing: run nurelcode key set ${key}`}\n`)
    }
    return
  }
  if (!["set", "remove"].includes(target) || !name) throw new Error("Use key set NAME, key list or key remove NAME")
  if (!KEY_NAME.test(name)) throw new Error(`${name} is not an environment variable name`)
  if (target === "remove") {
    const { confirmed, unconfirmed } = await import("./confirm.js")
    const answer = await confirmed(`Remove ${name} from ${store.where}? A provider that reads it needs it set again.`, { yes })
    if (!answer.agreed) {
      process.stderr.write(`${unconfirmed(`Nothing removed: ${name} stays in ${store.where}`, answer.asked)}\n`)
      process.exitCode = 1
      return
    }
    process.stdout.write(await store.remove(name) ? `Removed ${name} from ${store.where}.\n` : `${name} was not saved in ${store.where}.\n`)
    return
  }
  const value = await secretInput(`Value for ${name} (hidden): `)
  if (!value) throw new Error("No value was entered; nothing was saved")
  await store.set(name, value)
  process.stdout.write(`Saved ${name} in ${store.where}. nurelcode uses it whenever ${name} is not set in the environment, with no restart: running checks and requests from their next one, agents once nothing runs.\n`)
}

// The short command beside this NurelCode's nurelcode command (src/shortcut.js), the one the shell
// runs first: shown, added or changed with the check setup makes, or removed when it is NurelCode's own.
async function shortcutCommand([target, name, extra]) {
  const { findLaunchers, freeShort, removeLauncher, shortProblem, writeLaunchers } = await import("./shortcut.js")
  if (!(target === undefined && name === undefined || target === "add" && name && extra === undefined || target === "remove" && name === undefined))
    throw new Error("Use shortcut, shortcut add NAME or shortcut remove")
  const launcher = (await findLaunchers(fileURLToPath(new URL("./entry.js", import.meta.url)))).find((item) => path.basename(item.file) === "nurelcode")
  if (!launcher) throw new Error(`This NurelCode has no nurelcode command on PATH, in ~/.local/bin or in ~/bin yet: run ./setup.sh in ${fileURLToPath(new URL("../../../", import.meta.url))} first`)
  const folder = path.dirname(launcher.file)
  const current = launcher.short === "-" ? undefined : launcher.short
  if (target === "add") {
    const problem = await shortProblem(name, { directory: folder })
    if (problem) throw new Error(problem)
    await writeLaunchers(launcher.file, { ...launcher, short: name }, launcher.short)
    process.stdout.write(`${name} now runs NurelCode, the same as nurelcode (${path.join(folder, name)})${current && current !== name ? `; ${current} was removed` : ""}.\n`)
    return
  }
  if (target === "remove") {
    if (!current) return process.stdout.write("There is no short command to remove.\n")
    const file = path.join(folder, current)
    if (!await removeLauncher(file)) throw new Error(`${file} is not NurelCode's launcher, so it stays as it is. nurelcode shortcut add NAME sets another short command.`)
    await writeLaunchers(launcher.file, { ...launcher, short: "-" }, undefined)
    process.stdout.write(`Removed the short command ${current}; nurelcode stays.\n`)
    return
  }
  const free = current ? undefined : await freeShort({ directory: folder })
  process.stdout.write(current ? `Short command: ${current} (${path.join(folder, current)}), the same as nurelcode.\n`
    : `No short command. Add one with nurelcode shortcut add NAME${free ? ` (${free} is free)` : ""}.\n`)
}

// A model server the user names, added with every model it serves, or the one --model names; --main
// makes that model main. A missing registry is created first, with no other server in it. The
// key's variable is named with --key-env; its value comes from the environment or nurelcode key set.
async function endpointCommand([target, url, extra], values, filename, workspace) {
  if (target !== "add" || !url || extra !== undefined) throw new Error("Use endpoint add URL [--name NAME] [--key-env NAME] [--model ID] [--main]")
  const { readEndpoint, addEndpoint, serverProvider } = await import("./endpoint-setup.js")
  // A nurel gateway is set up as connect sets it up: its key, its roles, @main.
  const { gatewayHello } = await import("./nurel-connect.js")
  if (values["provider-kind"] !== "openrouter" && await gatewayHello(serverProvider({ url, kind: values["provider-kind"] }).baseURL)) {
    if (values.model !== undefined) throw new Error(`${url} is a nurel gateway: it offers its roles and models together, so leave out --model (choose main with nurelcode model select)`)
    const { connectGateway } = await import("./connect-command.js")
    return connectGateway(url, values, filename, workspace)
  }
  const gatewayOption = GATEWAY_OPTIONS.find((key) => values[key] !== undefined)
  if (gatewayOption) throw new Error(`--${gatewayOption} requires a Nurel Connect gateway. Check the URL or omit this option for a model server.`)
  if (values["key-env"]) await loadKeys([values["key-env"]])
  const read = await readEndpoint({ url, kind: values["provider-kind"], keyEnv: values["key-env"] })
  const listed = (models) => `${models.slice(0, 8).map((model) => model.id).join(", ")}${models.length > 8 ? ` and ${models.length - 8} more` : ""}`
  const named = values.model === undefined ? undefined : read.models.find((model) => model.id === values.model)
  if (values.model !== undefined && !named) throw new Error(`${read.provider.baseURL} does not list ${values.model}; it lists ${listed(read.models)}`)
  if (read.provider.kind === "openrouter" && !named) throw new Error("OpenRouter lists hundreds of models; name the one to add with --model ID (nurelcode catalog openrouter --tools lists them)")
  const models = named ? [named] : read.models
  if (values.main && models.length !== 1) throw new Error(`${read.provider.baseURL} lists ${models.length} models (${listed(models)}); choose the main one with --model ID`)
  const created = await createRegistry(filename)
  const added = { provider: undefined, models: [], backup: undefined }
  const updated = await updateRegistry(filename, async (current) => {
    const result = addEndpoint(current, { name: values.name, provider: read.provider, models, main: values.main ? models[0].id : undefined })
    Object.assign(added, { provider: result.provider, models: result.models, backup: created ? undefined : await backupRegistry(filename, "endpoint-add") })
    return result.registry
  }, { workspace })
  process.stdout.write(`${created ? `Created ${filename}\n` : ""}Added ${added.provider} (${read.provider.baseURL}) with ${added.models.length === 1 ? added.models[0] : `${added.models.length} models: ${added.models.slice(0, 8).join(", ")}${added.models.length > 8 ? ", …" : ""}`}.`
    + `${values.main ? ` ${await choiceWording(filename, workspace, "main", "Main", updated.main)}` : updated.main === null ? " There is no main model yet: add one with --main, or run nurelcode model select PROVIDER/ALIAS." : ""} Restart nurelcode to use it.\n`
    + `${keyReady(read.provider) ? "" : `Save its key with nurelcode key set ${read.provider.apiKeyEnv} before starting nurelcode.\n`}${added.backup ? `Backup of the previous registry: ${added.backup}\n` : ""}`)
}

// The scope of a choice command (updateRegistry): this project's, or with --default every project's
// default for the choice at key, which this project then follows too.
function choiceScope(values, workspace, key) {
  return values.default ? { workspace, defaults: [key] } : { workspace }
}

// nurelcode update (src/update.js): --json writes one event per line, for the UI's /update; --apply
// runs this release's own setup steps after an older release's fast-forward (the contract there).
async function updateCommand(values) {
  const { applyUpdate, updateLines, updateNurelCode } = await import("./update.js")
  // A reader that went away (a UI closed mid-update) never stops the update half way.
  process.stdout.on("error", () => {})
  const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`)
  // --apply runs setup steps for the checkout as it is: it looks for no release and moves to none.
  if (values.apply && (values.check || values.to !== undefined)) throw new Error("nurelcode update --apply runs the setup steps of the version checked out; it takes neither --check nor --to")
  if (values.apply) {
    const applied = await applyUpdate({ report: emit }).then((result) => ({ ok: true, ...result }), (error) => ({ ok: false, error: error.message }))
    emit({ type: "result", ...applied })
    if (!applied.ok) process.exitCode = 1
    return
  }
  const shown = (event) => process.stdout.write(`${(event.type === "plan" ? updateLines({ state: "updating", ...event }) : [event.text]).join("\n")}\n`)
  const result = await updateNurelCode({ check: values.check, to: values.to, interactive: !values.json && Boolean(process.stdin.isTTY && process.stdout.isTTY), report: values.json ? emit : shown })
  if (["refused", "failed"].includes(result.state)) process.exitCode = 1
  if (values.json) return emit({ type: "result", ...result })
  const lines = updateLines(result, { summary: result.state !== "updated" })
  const text = `${[...lines, ...result.state === "updated" && !result.migration ? ["Restart NurelCode to use it."] : []].join("\n")}\n`
  if (process.exitCode) process.stderr.write(text)
  else process.stdout.write(text)
}

// Whether the registry is set up for a host to run (a main model chosen): a first launch runs its
// onboarding in this terminal instead.
async function hostable(registry, workspace) {
  const [{ loadRegistry }, { needsMain }] = await Promise.all([import("./registry.js"), import("./endpoint-setup.js")])
  return loadRegistry(registry, workspace).then((loaded) => !needsMain(loaded), () => false)
}

// shared: the registry every project folder shares (NURELCODE_REGISTRY, as the installed command sets
// it, else this checkout's), used unless the command line names another with --registry. Each project
// keeps its own model choices in it (src/registry.js); the project is --workspace, else the current folder.
// screen: the loading screen entry.js already shows for a launch of the terminal UI (src/launch-screen.js).
export async function main(args = process.argv.slice(2), { registry: shared = process.env.NURELCODE_REGISTRY ?? fileURLToPath(new URL("../../../.nurel/workflow.json", import.meta.url)), screen: drawn } = {}) {
  // When this launcher's modules were loaded, for its startup timeline.
  const entered = Date.now()
  // The launcher stays in ps and top while a session runs: listed as nurelcode, not node.
  process.title = "nurelcode"
  // ssh, remote, send and companion run on the user's Mac with ssh's own options and file names: no
  // registry, and none of NurelCode's options, applies to them. Only the --registry and --workspace before
  // the command are NurelCode's: what follows it is ssh's, a remote command's options included.
  const leading = pathOptions(args, true)
  if (["ssh", "remote", "send", "companion"].includes(leading.rest[0])) {
    const { companionCommand } = await import("./companion-ssh.js")
    return companionCommand(leading.rest)
  }
  // The collab board's own command (bin/collab.mjs, src/collab-cli.js), with its own options.
  if (leading.rest[0] === "collab") {
    if (leading.rest.some((arg) => ["-h", "--help"].includes(arg))) return void process.stdout.write((await import("./help.js")).commandHelp(["collab"]))
    const { collabCLI } = await import("./collab-cli.js")
    process.exitCode = await collabCLI({ args: leading.rest.slice(1) })
    return
  }
  // --registry and --workspace work anywhere on the command line, also for the commands below, which
  // parse options of their own.
  const named = pathOptions(args)
  // Never infer a parent project for deletion, even when launched from a subdirectory.
  if (named.rest[0] === "project" && named.rest[1] === "clear") {
    if (named.rest.some((arg) => ["-h", "--help"].includes(arg)))
      return void process.stdout.write((await import("./help.js")).commandHelp(["project", "clear"]))
    const { clearCommand } = await import("./project-clear.js")
    return clearCommand(named.rest.slice(2), { workspace: named.workspace ?? process.cwd(), registry: named.registry ?? shared })
  }
  // The project every command works on, found here once (src/project-root.js): --workspace, else the
  // project the current folder is in, which a command run in a subfolder says it chose.
  let found = named.workspace === undefined ? await findProject(process.cwd()) : { folder: await realpath(path.resolve(named.workspace)).catch(() => path.resolve(named.workspace)) }
  const localAttach = named.rest[0] === "host" && named.rest[1] === "attach" && named.rest.slice(2).every((arg) => arg === "--new")
  const interactive = process.stdin.isTTY && process.stdout.isTTY
  const launch = !process.env[HOST_VARIABLE] && (found.why || interactive)
    ? (await import("./launch-screen.js")).plainLaunch(args) : undefined
  if (named.workspace === undefined && (localAttach || launch && !launch.session)) {
    if (/\/\.nurel\/(worktrees|reviews)\//.test(found.folder))
      throw new Error("This is an agent's private checkout. Open the owning project and watch the agent there.")
    if (found.why) {
      drawn?.release()
      const { chooseWorkspace } = await import("./workspace-choice.js")
      const folder = await chooseWorkspace(process.cwd(), found)
      if (!folder) return
      found = { folder }
      drawn = undefined
    }
  }
  // Said once the command is known to work on the project (never a machine's command, or help).
  const tell = (command) => {
    if (!found.why || machineCommand(command)) return
    if (drawn) return drawn.note(`Project: ${found.folder} (${found.why}).`)
    process.stderr.write(`Project: ${found.folder} (${found.why}).\n`)
  }
  // A machine's NurelCode hosts (src/host.js), which nurelcode remote asks over ssh: options of their own,
  // and the registry only for the launches they start. --workspace names the project, as its DIR does.
  if (named.rest[0] === "host") {
    const { hostCommand } = await import("./host.js")
    // A host command that names its folder (or session) does not use the project found here.
    if (named.rest.filter((arg) => !arg.startsWith("-")).length <= 2 && !named.rest.some((arg) => ["-h", "--help", "help"].includes(arg))) tell("host")
    return hostCommand([...named.rest.slice(1), ...named.workspace === undefined ? [] : [named.workspace]], { registry: path.resolve(named.registry ?? shared), workspace: found.folder })
  }
  // What the sessions take and deleting those nothing needs (src/sessions.js): options of their own, no
  // registry or project: they are the machine's.
  if (named.rest[0] === "sessions") {
    if (named.rest[1] === "prune" && named.workspace !== undefined && !named.rest.some((arg) => ["-h", "--help", "help"].includes(arg)))
      throw new Error("sessions prune covers every project on this machine and cannot use --workspace. Run nurelcode project clear in the exact project root to preview a project reset.")
    const { sessionsCommand } = await import("./sessions.js")
    return sessionsCommand(named.rest.slice(1))
  }
  // nurelcode in a terminal (or -c, -s ID, --workspace DIR) works through the project's host, as nurelcode
  // remote does: it attaches to the one already running (started in the background when none runs) and
  // opens the session the project had on screen last, so a second launch never runs a second NurelCode
  // with a session of its own beside the first. Leaving it leaves the host and its agents running;
  // nurelcode host stop ends them.
  const hosted = interactive && process.env.NURELCODE_OWN_LAUNCH !== "1" ? launch : undefined
  if (hosted && await hostable(path.resolve(named.registry ?? shared), found.folder)) {
    const { hostCommand } = await import("./host.js")
    tell("run")
    const folder = named.workspace === undefined ? [] : ["--", found.folder]
    return hostCommand(["attach", ...hosted.session ? ["--session", hosted.session] : [], ...folder], { registry: path.resolve(named.registry ?? shared), screen: drawn, workspace: found.folder })
  }
  const delimiter = args.indexOf("--")
  const before = args.slice(0, delimiter < 0 ? undefined : delimiter)
  // The command line is checked against the commands' table (src/cli-commands.js) before anything is
  // read: read leniently first, so an option no command has is refused naming the command's own.
  const lenient = parseArgs({ args: before, allowPositionals: true, strict: false, tokens: true, options: PARSE_OPTIONS })
  const given = [...new Set(lenient.tokens.filter((token) => token.kind === "option").map((token) => token.name))]
  if ((!lenient.values.help || removedCommand(lenient.positionals[0])) && (lenient.positionals.length || given.length || delimiter >= 0)) {
    // Options without a command launch (nurelcode --workspace DIR, --allow-all, --agent NAME, -c, -s ID,
    // nurelcode -- ARGS), except -v, which says the version.
    const implied = lenient.positionals.length ? [] : [given.includes("version") ? "version" : "run"]
    tell(checkCommand([...implied, ...lenient.positionals], given, { passthrough: delimiter >= 0 }).path[0])
  }
  const parsed = parseArgs({ args: before, allowPositionals: true, options: PARSE_OPTIONS })
  // The workspace's real path: the runtime works there (its working directory resolves links, as
  // macOS's /tmp is /private/tmp), and plugins know main's own Instance by it. A folder that does not
  // exist yet keeps the name given.
  const workspace = found.folder
  const [action, target] = parsed.positionals
  const filename = path.resolve(parsed.values.registry ?? shared)
  const resume = parsed.values.session !== undefined || parsed.values.continue
  // Launch options without a subcommand still launch, as checked above.
  const command = action ?? (parsed.values.help || !given.length && delimiter < 0 ? undefined : parsed.values.version ? "version" : "run")
  if (parsed.values.help || command === "help" || !command) {
    const { commandHelp } = await import("./help.js")
    return void process.stdout.write(commandHelp(parsed.positionals))
  }
  if (parsed.values.opencode !== undefined) process.stderr.write("--opencode is now --runtime PATH; the old name still works for now.\n")
  // The database guard reads it from the launch's environment (src/runtime.js guardDatabase).
  if (parsed.values["allow-older-runtime"]) process.env[ALLOW_OLDER_VARIABLE] = "1"
  if (userDecision(command, target, parsed.positionals[2])) {
    const { agentCommand } = await import("./permissions-command.js")
    if (agentCommand(process.env)) throw new Error("Only the user can make this decision. Stop here and report what needs approval. Do not retry from another terminal.")
  }
  if (command === "desktop") {
    const { desktop } = await import("./desktop.js")
    return void process.stdout.write(await desktop(target, parsed.positionals[2], named.workspace ? workspace : process.cwd()) + "\n")
  }
  // The production guard's records need no registry or model (src/production-command.js).
  if (command === "production") {
    const { productionCommand } = await import("./production-command.js")
    process.stdout.write(await productionCommand({ workspace, registry: filename }, parsed.positionals, parsed.values))
    return
  }
  // The user's per-project permission level (src/permissions.js), kept outside the registry and the project.
  if (command === "permissions") {
    const { permissionsCommand } = await import("./permissions-command.js")
    const ask = async (question) => {
      const { createInterface } = await import("node:readline/promises")
      const terminal = createInterface({ input: process.stdin, output: process.stdout })
      return terminal.question(question).catch(() => "").finally(() => terminal.close())
    }
    process.stdout.write(await permissionsCommand({ workspace, registry: await loadRegistry(filename, workspace).catch(() => undefined), io: process.stdin.isTTY && process.stdout.isTTY ? { ask } : {} },
      parsed.positionals, parsed.values))
    return
  }
  if (parsed.values.default && command === "agent" && target === "update" && parsed.values.model === undefined)
    throw new Error("--default applies to agent update with --model: it makes the agent's model every project's default")
  const allowAll = ["run", "config"].includes(command) && (parsed.values["allow-all"] === true || process.env[ALLOW_ALL_VARIABLE] === "1")
  // Main and the chat agents without permission prompts, as the user saved for this folder (nurelcode permissions skip on).
  const skipping = ["run", "config"].includes(command) && await import("./permissions.js").then((module) => module.projectLevel(workspace)) === "skip"
  if (parsed.values.version || command === "version") {
    const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
    // The runtime a launch would run (its version is cached per build), beside the pin when they differ.
    const actual = await runtimeVersion(runtimeExecutable(parsed.values.runtime ?? parsed.values.opencode), path.join(path.dirname(filename), "runtime-version.json"))
    process.stdout.write(`NurelCode ${manifest.version} (runtime ${actual ?? "unknown"}${actual === RUNTIME.version ? "" : `; pinned ${RUNTIME.version}`})\n`)
    return
  }
  // The update works on NurelCode's own checkout, never the project: it needs no registry.
  if (["migrate", "uninstall"].includes(command)) {
    const { installation } = await import("./installation.js")
    process.stdout.write(await installation(command, parsed.values))
    return
  }
  if (command === "update") {
    await updateCommand(parsed.values)
    return
  }
  if (command === "theme") {
    await themeCommand(parsed.positionals.slice(1), workspace)
    return
  }
  // A backup of the registry put back (src/registry.js restoreRegistry): the registry is never read
  // first, so this repairs one that cannot be used.
  if (command === "registry") {
    const restored = await restoreRegistry(filename, parsed.positionals[2])
    process.stdout.write(`Restored ${filename} from ${restored.from}.${restored.kept ? ` The file it replaced is kept as ${restored.kept}.` : ""}\n`)
    return
  }
  if (command === "key") {
    await keyCommand(parsed.positionals.slice(1), filename, parsed.values.yes)
    return
  }
  // The short command lives beside the installed nurelcode command, not in a project or the registry.
  if (command === "shortcut") {
    await shortcutCommand(parsed.positionals.slice(1))
    return
  }
  // NurelCode plugins belong to the user, not to a project; a model-backed one reads the registry if there is one.
  if (command === "plugin") {
    await pluginCommand(parsed.positionals.slice(1), parsed.values, filename, workspace)
    return
  }
  // The 3D model catalogue belongs to the user, not to a project; its sync is the only network path for
  // its metadata (src/asset-sync.js).
  if (command === "assets") {
    const { assetsCommand } = await import("./asset-sync.js")
    await assetsCommand(parsed.positionals.slice(1))
    return
  }
  if (command === "testing" && target === "baseline") {
    const { baselineDecision, baselineStatus } = await import("./visual-baseline.js")
    const [, , action, id] = parsed.positionals
    if (!action) return void process.stdout.write(JSON.stringify(await baselineStatus(workspace) ?? { active: false }, null, 2) + "\n")
    if (parsed.positionals.length !== (action === "approve" ? 4 : 3) || !(action === "clear" || action === "approve" && /^view-\d+-[a-f0-9]{8}$/.test(id)))
      throw new Error("Use testing baseline, testing baseline approve VIEW_ID or testing baseline clear")
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Only the user can change visual approval in a terminal.")
    return void process.stdout.write(await baselineDecision(workspace, action === "clear" ? "clear" : id) + "\n")
  }
  if (command === "testing" && target === "play") {
    const { integratedPlay } = await import("./visual-baseline.js")
    // A detached browser needs a chance to close and remove its profile.
    const controller = new AbortController()
    const interrupt = (signal) => controller.abort(signal)
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"]
    signals.forEach((signal) => process.on(signal, interrupt))
    try {
      const result = await integratedPlay(workspace, { signal: controller.signal })
      controller.signal.throwIfAborted()
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      process.exitCode = result.passed ? 0 : 1
    } catch (error) {
      if (!controller.signal.aborted) throw error
      process.exitCode = exitCode(null, controller.signal.reason)
    } finally {
      signals.forEach((signal) => process.off(signal, interrupt))
    }
    return
  }
  if (command === "godot") {
    const { godotCommand } = await import("./plugins/godot/command.js")
    process.exitCode = await godotCommand(parsed.positionals.slice(1), { directory: workspace })
    return
  }
  if (command === "endpoint") {
    await endpointCommand(parsed.positionals.slice(1), parsed.values, filename, workspace)
    return
  }
  if (command === "connect") {
    const { connectCommand } = await import("./connect-command.js")
    await connectCommand(parsed.positionals.slice(1), parsed.values, filename, workspace)
    return
  }
  if (command === "rea") {
    const { reaCommand } = await import("./rea-command.js")
    process.stdout.write(`${JSON.stringify(await reaCommand(workspace, filename, parsed.positionals, parsed.values), null, 2)}\n`)
    return
  }
  if (command === "runtime") {
    if (!parsed.values.candidate) throw new Error("runtime verify needs --candidate PATH, the runtime binary to check")
    const { reportPath, verifyRuntime, verifyTable } = await import("./runtime-verify.js")
    const report = await verifyRuntime({ candidate: parsed.values.candidate, modules: parsed.values["plugin-modules"], only: parsed.values.only?.split(","), keep: parsed.values.keep })
    const saved = reportPath(filename, report.version)
    await mkdir(path.dirname(saved), { recursive: true })
    await writeFile(saved, `${JSON.stringify(report, null, 2)}\n`)
    process.stdout.write(parsed.values.json ? `${JSON.stringify(report, null, 2)}\n` : `${verifyTable(report)}Report: ${saved}\n`)
    if (report.checks.some((check) => !check.ok)) process.exitCode = 1
    return
  }
  if (parsed.values.session !== undefined && !parsed.values.session) throw new Error("--session requires a session ID")
  if (parsed.values.session !== undefined && parsed.values.continue) throw new Error("Choose --session or --continue")
  const listItems = target === "list"
  // The goal ledger belongs to the workspace; it needs no model registry.
  if (command === "goal") {
    const { savedGoals, reuseGoal, setGoalSwarm, swarmMode, loadGoal, assessGoal, goalSnapshot, goalSummary, baselineChanges, confirmGoal, criterionChanges, historyResets, decideProposal, decideProposals, lessonProposals, pendingGoalChanges, settingProposals, shownGoal, shownToken, undoCriterionChange, undoProvisionalGoal, waitingCriterionChanges } = await import("./goal.js")
    const { finishOf } = await import("./finish.js")
    const usage ="Use goal show, goal list, goal reuse ID, goal swarm on|off, goal relentless, goal accept|reject PROPOSAL [--reason TEXT], goal accept|reject --all, goal undo CHANGE, or goal confirm|undo GOAL:TOKEN as goal show prints it"
    if (target === "relentless") {
      const { controlRun, runReport } = await import("./relentless.js")
      const action = parsed.positionals[2] ?? "status"
      const saved = parsed.positionals[3]
      const options = parsed.values
      if (!["on", "off", "status", "queue", "clear"].includes(action) || (action === "queue") !== Boolean(saved))
        throw new Error("Use goal relentless on, off, status, queue ID or clear")
      if (action !== "on" && ["run-minutes", "turns", "tokens", "retries", "overnight", "research"].some((key) => options[key] !== undefined))
        throw new Error("Set limits, --research and --overnight with goal relentless on")
      if (action !== "status") {
        const ledger = await loadGoal(workspace)
        await controlRun(workspace, action, { shown: shownGoal(ledger), expected: ledger.goal?.relentless?.id ?? null, saved,
          minutes: options["run-minutes"], turns: options.turns, tokens: options.tokens, retries: options.retries, overnight: options.overnight, research: options.research })
      }
      process.stdout.write((await runReport(workspace)).lines.join("\n") + "\n")
      return
    }
    if (listItems || target === "reuse" || target === "swarm") {
      const value = parsed.positionals[2]
      if (parsed.positionals.length !== (listItems ? 2 : 3)) throw new Error(usage)
      const ledger = await loadGoal(workspace)
      const shown = shownGoal(ledger)
      if (target === "swarm") {
        if (!["on", "off"].includes(value)) throw new Error(usage)
        if (!shown) throw new Error("Choose a goal in /goal first.")
        const goal = await setGoalSwarm(workspace, value === "on", shown)
        process.stdout.write(`Swarm ${value} for ${goal.id} · ${goal.statement}\n${goal.swarm ? "Main can use spare coders during work on this goal." : "Existing tasks can finish."}\n`)
        return
      }
      const saved = await savedGoals(workspace)
      if (listItems) {
        const swarm = swarmMode(ledger.goal)
        process.stdout.write([ledger.goal ? `Current ${ledger.goal.id} · ${ledger.goal.statement} · Swarm ${swarm?.research ? "managed by Research" : swarm ? "on" : "off"}` : "No current goal",
          ...saved.map((item) => `Saved ${item.id} · ${item.statement} · ${item.finish} · ${item.criteria.length} criteria`)].join("\n") + "\n")
        return
      }
      const prior = saved.find((item) => item.id === value)
      if (!prior) throw new Error("Choose a saved goal ID from nurelcode goal list.")
      const goal = await reuseGoal(workspace, prior, shown)
      process.stdout.write(`Started ${goal.id} from ${prior.id} · ${goal.statement}\nVerify its criteria again. Swarm starts off.\n`)
      return
    }
    if (!target || target === "show") {
      const assessed = await assessGoal(workspace, await loadGoal(workspace))
      const snapshot = goalSnapshot(assessed)
      const lessons = lessonProposals(assessed).length
      const settings = settingProposals(assessed).length
      const changes = criterionChanges(assessed)
      const waiting = waitingCriterionChanges(assessed).length
      // Finishing the goal is the user's call: before it, every criterion change since the goal was set.
      const finish = pendingGoalChanges(assessed).find((item) => item.action === "finish")
      const baseline = finish && baselineChanges(assessed)
      const archived = assessed.goal?.archivedChanges ?? 0
      const resets = historyResets(assessed).map((reset) => `${reset.wording} (${reset.why}${reset.kept ? `; kept as ${reset.kept}` : ""}; ${reset.unchecked} archived change${reset.unchecked === 1 ? "" : "s"} can no longer be checked).`)
      process.stdout.write(`${snapshot ? `${snapshot}\n\n${JSON.stringify({ finish: goalSummary(assessed).goal?.finish, criteria: assessed.criteria.map((item) => ({ id: item.id, state: item.state, ...item.state === "dropped" ? {} : { finish: finishOf(assessed.goal, item) }, text: item.text, ...(item.stale?.length ? { stale: item.stale } : {}), ...(item.unknown?.length ? { unknown: item.unknown } : {}) })), pending: pendingGoalChanges(assessed) }, null, 2)}\n` : "No goal yet. The coordinator proposes one when you state a goal; accept it here or with /goal.\n"}${assessed.goal?.provisional ? `${["", `Goal ${assessed.goal.id} is provisional: main set it from your request, and its criteria are main's plan until you confirm it.`,
        `  nurelcode goal confirm ${shownToken(shownGoal(assessed))} [--text "the goal in your words"]   confirm it as shown here`, `  nurelcode goal undo ${shownToken(shownGoal(assessed))}   undo it`,
        "  Either acts only while the goal is as shown here; after a change, run goal show again."].join("\n")}\n` : ""}${finish ? `${["", `Before you accept ${finish.id} (finish), the criteria against what you set:`, ...baseline ? baseline.length ? baseline.map((line) => `  ${line}`) : ["  unchanged"] : ["  (this goal was set before NurelCode kept what you set; the changes below are what it recorded)"]].join("\n")}\n` : ""}${changes.length ? `${["", "Criteria changes, newest first (nurelcode goal undo CHANGE takes back one of main's):", ...changes.slice(0, 30).flatMap((item) => [`  ${item.id} ${item.when} ${item.status === "undone" ? `(undone ${item.undone}) ` : item.status === "accepted" ? "(yours) " : ""}${item.criterion} ${item.change}`, `     Why: ${item.reason}`]),
        ...changes.length > 30 || archived ? [`  (${changes.length > 30 ? `${changes.length - 30} more here` : ""}${changes.length > 30 && archived ? ", " : ""}${archived ? `${archived} earlier in .nurel/goals/changes/${assessed.goal.id}.jsonl, which can no longer be undone` : ""})`] : []].join("\n")}\n` : ""}${resets.length ? `${resets.join("\n")}\n` : ""}${waiting ? `${waiting} criterion change${waiting === 1 ? "" : "s"} from before await${waiting === 1 ? "s" : ""} you: nurelcode goal accept --all or goal reject --all\n` : ""}${lessons ? `${lessons} proposed lesson${lessons === 1 ? "" : "s"} (working rules for the team, not goal changes) await you: nurelcode lessons\n` : ""}${settings ? `${settings} proposed team setting${settings === 1 ? "" : "s"} await${settings === 1 ? "s" : ""} you: nurelcode team show\n` : ""}`)
      if (assessed.goal?.relentless) {
        const { runReport } = await import("./relentless.js")
        process.stdout.write("\n" + (await runReport(workspace)).lines.join("\n") + "\n")
      }
      return
    }
    // The provisional goal as goal show printed it (GOAL:TOKEN): confirmed, in the user's words with
    // --text, or undone, only while it still is so.
    if (["confirm", "undo"].includes(target) && /^G\d+:/.test(parsed.positionals[2] ?? "")) {
      const token = parsed.positionals[2]
      if (parsed.positionals.length > 3 || !/^G\d+:[0-9a-f]{12}$/.test(token) || target === "undo" && parsed.values.text !== undefined) throw new Error(usage)
      if (target === "undo") {
        const goal = await undoProvisionalGoal(workspace, { by: "user", token })
        process.stdout.write(`Undid provisional goal ${goal.id}; there is no goal now. The coordinator sees it in its next goal snapshot or status call.\n`)
        return
      }
      const goal = await confirmGoal(workspace, { by: "user", token, ...(parsed.values.text === undefined ? {} : { statement: parsed.values.text }) })
      process.stdout.write(`${parsed.values.text === undefined ? `Confirmed goal ${goal.id}: its criteria are your contract now.` : `Goal ${goal.id} is yours in your words; its criteria stay main's plan, which you may pin in /goal.`} The coordinator sees it in its next goal snapshot or status call.\n`)
      return
    }
    if (target === "confirm") throw new Error(usage)
    if (target === "undo") {
      if (!parsed.positionals[2] || parsed.positionals.length > 3) throw new Error(usage)
      const change = await undoCriterionChange(workspace, parsed.positionals[2], { by: "user" })
      const undone = change.action === "level" ? `${change.payload.criterion ?? "the goal"}'s finish level is ${change.undo.before.finish ?? "the goal's"} again`
        : `${change.payload.criterion} reads as it did before`
      process.stdout.write(`Undid ${change.id}: ${undone}. The coordinator sees it in its next goal snapshot or status call.\n`)
      return
    }
    if (!["accept", "reject"].includes(target) || (parsed.values.all ? parsed.positionals.length > 2 : !parsed.positionals[2])) throw new Error(usage)
    if (parsed.values.all) {
      // Exactly the criterion changes waiting now, each with the revision it targets; anything else waits.
      const shown = waitingCriterionChanges(await loadGoal(workspace)).map((item) => ({ id: item.id, rev: item.rev }))
      const results = await decideProposals(workspace, shown, { accept: target === "accept", by: "user", reason: parsed.values.reason })
      const ids = (status) => results.filter((item) => item.status === status).map((item) => item.id).join(", ")
      process.stdout.write(`${[...results.length ? [] : ["No criterion changes from before await you."],
        ...ids(target === "accept" ? "accepted" : "rejected") ? [`${target === "accept" ? "Accepted" : "Rejected"} ${ids(target === "accept" ? "accepted" : "rejected")}.`] : [],
        ...ids("obsolete") ? [`Retired ${ids("obsolete")} as obsolete: they changed nothing, and fresh evidence clears a stale criterion now.`] : [],
        ...results.filter((item) => item.refused).map((item) => `${item.id} still waits: ${item.refused}`)].join("\n")}\n`)
      return
    }
    const proposal = await decideProposal(workspace, parsed.positionals[2], { accept: target === "accept", by: "user", reason: parsed.values.reason, registry: filename })
    // Lesson proposals were decided here before /lessons existed; their ids still work, with a pointer.
    if (proposal.action === "lesson") process.stderr.write(`Note: ${proposal.id} is a lesson, not a goal change. Decide lessons with nurelcode lessons accept|reject ${proposal.id}; goal accept|reject still takes them for now.\n`)
    process.stdout.write(`${target === "accept" ? "Accepted" : "Rejected"} ${proposal.id}. ${proposal.action === "lesson" ? target === "accept" ? "Main gets the lesson in its next session, coders and reviewers with their next task." : "The lessons are unchanged." : "The coordinator sees the change in its next goal snapshot or status call."}\n`)
    return
  }
  // Lessons are the team's working rules, apart from the goal; main's lessons and project settings,
  // applied at once and undone here, share its ledger, as do proposals from before they applied at once.
  if (command === "lessons") {
    const { decideProposal, lessonProposals, loadGoal, projectChanges, undoProjectChange } = await import("./goal.js")
    const { LESSON_ROLES, carriedLessons, carriedWording, lessonBudget, lessonLabel, lessonsSize, lessonWording, loadLessons, readLessonLimits, selectLessons } = await import("./lessons.js")
    const usage ="Use lessons [list], lessons undo CHANGE, lessons accept PROPOSAL [--text TEXT], lessons reject PROPOSAL [--reason TEXT], or lessons accept|remove LESSON... for hand-added lessons (L3)"
    if (!target || listItems) {
      if (parsed.positionals.length > 2) throw new Error(usage)
      const lessons = await loadLessons(workspace)
      const ledger = await loadGoal(workspace)
      const pending = lessonProposals(ledger)
      const changes = projectChanges(ledger)
      if (!lessons.length && !pending.length && !changes.length) {
        process.stdout.write("No lessons yet. Main adds a working rule when a task teaches the team something, and sets this project's test settings when they block the work; each one is listed here, newest first, for you to undo.\n")
        return
      }
      const limits = await readLessonLimits(filename)
      const carried = await carriedLessons(workspace, { take: true })
      const waiting = lessons.filter((item) => item.unaccepted)
      process.stdout.write([...carried ? [carriedWording(carried), ""] : [], ...changes.length ? ["Changed by main, newest first (nurelcode lessons undo CHANGE):", ...changes.slice(0, 30).flatMap((item) => [`  ${item.id} ${item.when} ${item.status === "undone" ? `(undone ${item.undone}) ` : ""}${item.wording}`,
        `     Why: ${item.reason}`]), ""] : [],
        `Lessons (.nurel/lessons.md) · ${lessonsSize(lessons).toLocaleString("en-US")}/${limits.store.toLocaleString("en-US")} characters`, ...lessons.length ? lessons.map((item) => `  ${item.id} ${lessonLabel(item)}`) : ["  None yet."],
        // What each role's prompt gets before a task's own matches: the pinned lessons, then the newest.
        ...lessons.length ? ["", "Prompt budget per role (pinned first, then each task's matches, then the newest):",
          ...LESSON_ROLES.map((role) => `  ${role.padEnd(9)}${lessonBudget(selectLessons(lessons, role, { budget: limits.prompt }), limits.prompt)}`)] : [],
        // Hand-added lines are in no prompt until the user accepts them.
        ...waiting.length ? ["", `Hand-added, not accepted (in no prompt): nurelcode lessons accept ${waiting.map((item) => item.id).join(" ")} · nurelcode lessons remove ${waiting[0].id}`] : [],
        ...pending.length ? ["", "Proposed earlier, awaiting you:", ...pending.flatMap((item) => [`  ${item.id} ${lessonWording(item)}${item.replaces.length ? ` (replacing ${item.replaces.map((old) => old.id).join(", ")})` : ""}`,
          `     Why: ${item.reason} · proposed by ${item.by}`, `     nurelcode lessons accept ${item.id} [--text TEXT] · nurelcode lessons reject ${item.id}`])] : []].join("\n") + "\n")
      return
    }
    if (target === "undo") {
      if (!parsed.positionals[2] || parsed.positionals.length > 3) throw new Error(usage)
      const change = await undoProjectChange(workspace, parsed.positionals[2], { by: "user", registry: filename })
      process.stdout.write(`Undid ${change.id}. New tasks go without it${change.action === "lesson" ? ", and main's next session" : ""}.\n`)
      return
    }
    // A hand-added lesson (an L id) is accepted into the prompts or removed from the file.
    if (["accept", "remove"].includes(target) && parsed.positionals.length > 2 && parsed.positionals.slice(2).every((id) => /^L\d+$/.test(id))) {
      if (parsed.values.text !== undefined) throw new Error("--text rewords a proposal. Edit a hand-added lesson in .nurel/lessons.md before accepting it.")
      const { editLesson } = await import("./goal.js")
      for (const id of parsed.positionals.slice(2)) await editLesson(workspace, id, target === "accept" ? { accept: true } : { remove: true }, { registry: filename })
      process.stdout.write(`${target === "accept" ? "Accepted" : "Removed"} ${parsed.positionals.slice(2).join(", ")}.${target === "accept" ? " Main gets accepted lessons in its next session, coders and reviewers with their next task." : ""}\n`)
      return
    }
    if (!["accept", "reject"].includes(target) || !parsed.positionals[2] || parsed.positionals.length > 3) throw new Error(usage)
    const proposal = await decideProposal(workspace, parsed.positionals[2], { accept: target === "accept", by: "user", reason: parsed.values.reason, kind: "lesson", registry: filename, ...(parsed.values.text === undefined ? {} : { text: parsed.values.text }) })
    process.stdout.write(`${target === "accept" ? "Accepted" : "Rejected"} ${proposal.id} · ${lessonWording(proposal.payload)}\n${target === "accept" ? "Main gets it in its next session, coders and reviewers with their next task." : "The lessons are unchanged."}\n`)
    return
  }
  // Why the inference servers re-read prompts, from the workspace's request log; no registry or server is needed.
  if (command === "cache") {
    if (parsed.positionals.length > 2 || target !== undefined && target !== "show") throw new Error("Use cache [show] [--days N] [--json]")
    const days = parsed.values.days === undefined ? 2 : /^\d+$/.test(parsed.values.days) ? Number(parsed.values.days) : NaN
    if (!Number.isSafeInteger(days) || days < 1 || days > 90) throw new Error("Use --days with a whole number from 1 to 90")
    const { cacheReport, formatCacheReport, readCacheLog } = await import("./prefix-trace.js")
    const report = cacheReport(await readCacheLog(workspace, { days }), { days })
    process.stdout.write(parsed.values.json ? `${JSON.stringify(report, null, 2)}\n` : formatCacheReport(report))
    return
  }
  // Model servers on the local network (src/lan-scan.js): only their model lists are read.
  if (command === "scan") {
    const { formatFound, localRanges, parseRange, scanRange } = await import("./lan-scan.js")
    const range = target ?? localRanges()[0]
    if (!range || parsed.positionals.length > 2) throw new Error("Use scan [RANGE], such as nurelcode scan 192.168.1.0/24")
    const hosts = parseRange(range)
    process.stdout.write(`Looking for model servers on ${hosts.length} address${hosts.length === 1 ? "" : "es"} in ${range}…\n`)
    const found = await scanRange(hosts)
    process.stdout.write(found.length ? `${formatFound(found)}\nAdd one with nurelcode endpoint add URL (--main for the main model)${found.some((item) => item.kind === "nurel") ? ", a nurel gateway with nurelcode connect URL" : ""}.\n` : "No model server answered.\n")
    return
  }
  // Fast, resumable, verified copies to other machines (src/transfer.js); runs in the foreground.
  if (command === "transfer") {
    const { formatPlan, formatTransfer, listTransfers, planTransfer, runTransfer } = await import("./transfer.js")
    if (target === "list" && parsed.positionals.length === 2) {
      const records = (await listTransfers(workspace)).slice(0, 20)
      process.stdout.write(records.length ? `${records.map(formatTransfer).join("\n")}\n` : "No transfers yet.\n")
      return
    }
    if (parsed.positionals.length !== 3) throw new Error("Use transfer SOURCE DEST [--streams N] [--exclude PATTERN] [--bwlimit KBPS] [--dry-run] [--delete --yes], or transfer list")
    if (parsed.values.delete && !parsed.values.yes) throw new Error("--delete removes files at the destination that the source does not have; add --yes to confirm")
    const streams = parsed.values.streams === undefined ? 4 : Number(parsed.values.streams)
    if (!Number.isSafeInteger(streams) || streams < 1 || streams > 16) throw new Error("--streams takes a whole number from 1 to 16")
    const plan = await planTransfer({ source: parsed.positionals[1], destination: parsed.positionals[2], streams, excludes: parsed.values.exclude ?? [] })
    process.stdout.write(`${formatPlan(plan)}\n`)
    if (parsed.values["dry-run"]) return
    const controller = new AbortController()
    process.once("SIGINT", () => controller.abort())
    const record = await runTransfer(plan, { workspace, signal: controller.signal, deleteExtra: Boolean(parsed.values.delete), bandwidth: parsed.values.bwlimit,
      update: (change) => process.stderr.write(`\r${change.state}${change.attempts > 1 ? ` (attempt ${change.attempts})` : ""}   `) })
    process.stderr.write("\n")
    process.stdout.write(`${formatTransfer(record)}\n`)
    if (record.state !== "done") process.exitCode = 1
    return
  }
  // Bridge mode settings for this workspace (src/bridge.js); the running main picks them up at its next start.
  if (command === "bridge") {
    const { initBridge, readBridge, setBridgeEnabled } = await import("./bridge.js")
    if (!["init", "show", "off"].includes(target) || parsed.positionals.length > 2) throw new Error("Use bridge init --exchange DIR --peer NAME [--peer NAME] [--as NAME] [--merge auto|manual], bridge show or bridge off")
    if (target === "init") {
      if (!parsed.values.exchange || !parsed.values.peer?.length) throw new Error("bridge init needs --exchange DIR and at least one --peer NAME")
      const settings = await initBridge(workspace, { exchange: parsed.values.exchange, peers: parsed.values.peer, ...(parsed.values.as ? { as: parsed.values.as } : {}), ...(parsed.values.merge ? { merge: parsed.values.merge } : {}) })
      process.stdout.write(`Bridge on: main is ${settings.as} on ${settings.exchange}, coordinating for ${settings.peers.join(", ")}; ${settings.merge === "auto" ? "new tasks follow the registry's team policy" : "new coding tasks throughout this workspace use manual team mode: request reviews and integrate ready tasks explicitly; automatic team routing and recovery wait for the coordinator"}. Existing tasks keep their admitted policy. Restart nurelcode to start it.\n`)
      return
    }
    if (target === "off") {
      await setBridgeEnabled(workspace, false)
      process.stdout.write("Bridge off: main stops receiving peer messages within a few seconds.\n")
      return
    }
    const settings = await readBridge(workspace)
    process.stdout.write(settings ? `Bridge on: main is ${settings.as} on ${settings.exchange}, coordinating for ${settings.peers.join(", ")}; merges ${settings.merge}.\n` : "No bridge is on here (nurelcode bridge init sets one up).\n")
    return
  }
  // Where agents' time went, from the workspace's timing log; no registry or server is needed.
  if (command === "timing") {
    if (parsed.positionals.length > 1) throw new Error("Use timing [--days N] [--json]")
    const days = parsed.values.days === undefined ? 1 : /^\d+$/.test(parsed.values.days) ? Number(parsed.values.days) : NaN
    if (!Number.isSafeInteger(days) || days < 1 || days > 90) throw new Error("Use --days with a whole number from 1 to 90")
    const { formatTiming, readTiming, timingReport } = await import("./timing-log.js")
    const report = timingReport(await readTiming(workspace, { days }), { days })
    process.stdout.write(parsed.values.json ? `${JSON.stringify(report, null, 2)}\n` : formatTiming(report))
    return
  }
  // Why the repetition guard stopped recent generations, from the workspace's record; no registry is needed.
  if (command === "generation" && target === "guard-stops") {
    if (parsed.positionals.length > 2) throw new Error("Use generation guard-stops [--json]")
    const { formatGuardStops, readGuardStops } = await import("./guard-stops.js")
    const stops = await readGuardStops(workspace)
    process.stdout.write(parsed.values.json ? `${JSON.stringify(stops, null, 2)}\n` : formatGuardStops(stops))
    return
  }
  // How the latest launches started, from the timelines each records; no registry or server is needed.
  if (command === "startup") {
    if (parsed.positionals.length > 1) throw new Error("Use startup [--launches N] [--json]")
    const launches = parsed.values.launches === undefined ? 3 : /^\d+$/.test(parsed.values.launches) ? Number(parsed.values.launches) : NaN
    if (!Number.isSafeInteger(launches) || launches < 1 || launches > 20) throw new Error("Use --launches with a whole number from 1 to 20")
    const { formatStartup, readStartups, startupReport } = await import("./startup.js")
    const report = startupReport(await readStartups({ launches }))
    process.stdout.write(parsed.values.json ? `${JSON.stringify(report, null, 2)}\n` : formatStartup(report))
    return
  }
  // How the process's memory grew, from the record its threads keep; no registry or server is needed.
  if (command === "memory") {
    if (parsed.positionals.length > 1) throw new Error("Use memory [--since 2h|YYYY-MM-DD] [--now] [--json]")
    const since = sinceDate(parsed.values.since)
    const { formatMemory, memorySummary, readMemory, requestMemory } = await import("./memory-report.js")
    if (parsed.values.now && !await requestMemory(workspace)) process.stderr.write("No running NurelCode recorded its memory within 45 seconds; showing the record as it is.\n")
    const summary = memorySummary(await readMemory(workspace, { since }))
    process.stdout.write(parsed.values.json ? `${JSON.stringify(summary, null, 2)}\n` : formatMemory(summary))
    return
  }
  // A lock nurelcode on another machine holds is never taken over by itself (src/lock.js releaseLock):
  // the user releases it here, once they confirm its session has ended; no registry or server is needed.
  if (command === "lock") {
    if (target !== "release" || parsed.positionals.length !== 3 || !parsed.values.host) throw new Error("Use lock release LOCK --host HOST [--yes]")
    const { releaseLock } = await import("./lock.js")
    const { confirmed } = await import("./confirm.js")
    const asked = { refused: false }
    const result = await releaseLock(path.resolve(workspace, parsed.positionals[2]), parsed.values.host, { confirm: async (question) => {
      if (!parsed.values.yes) process.stdout.write(`${question}\n`)
      const answer = await confirmed("Release it?", { yes: parsed.values.yes })
      asked.refused = !answer.agreed && !answer.asked
      return answer.agreed
    } })
    process.stdout.write(asked.refused ? "Nothing released: there is no terminal to confirm in; run it again with --yes to release it.\n" : result.line)
    if (!result.released) process.exitCode = 1
    return
  }
  // What the team spent, from the workspace's team store; no model registry or server is needed.
  if (command === "team" && target === "stats") {
    if (parsed.positionals.length !== 2) throw new Error("Use team stats [--days N] [--json]")
    const { teamStore } = await import("./team-store.js")
    const { formatTeamStats, teamStats } = await import("./team-stats.js")
    const days = parsed.values.days === undefined ? 7 : /^\d+$/.test(parsed.values.days) ? Number(parsed.values.days) : NaN
    const store = await teamStore(workspace, { initialize: false }).catch((error) => { if (error.code === "ENOENT") return; throw error })
    if (!store) {
      process.stdout.write(parsed.values.json ? "null\n" : "No coding team has worked in this project yet.\n")
      return
    }
    const stats = await teamStats(store, { days })
    // Health: program starts timed now, and the merge gate as it stands.
    const { measureStarts, startTargets } = await import("./start-cost.js")
    const { formatHealth, gateHealth } = await import("./team-gate-watch.js")
    const health = { starts: await measureStarts(await startTargets()), gate: await gateHealth(store) }
    process.stdout.write(parsed.values.json ? `${JSON.stringify({ ...stats, health }, null, 2)}\n` : `${formatTeamStats(stats)}\n${formatHealth(health)}`)
    return
  }
  // A planned outage (src/team-pause.js): the running NurelCode winds the team down and resumes it;
  // the pause stays in the team store across restarts. Needs no model registry or server.
  if (command === "team" && ["pause", "resume"].includes(target)) {
    if (parsed.positionals.length !== 2) throw new Error(target === "pause" ? "Use team pause [--reason TEXT]" : "Use team resume")
    const { teamStore } = await import("./team-store.js")
    const { createPauseController, formatPause, pauseTeam, readTeamPause, resumeTeam, WRAP_UP_MINUTES } = await import("./team-pause.js")
    const store = await teamStore(workspace, { initialize: false }).catch((error) => { if (error.code === "ENOENT") return; throw error })
    if (!store) {
      process.stdout.write(`No coding team has worked in this project yet, so there is nothing to ${target}.\n`)
      return
    }
    if (target === "resume") {
      const resumed = await resumeTeam(store, { by: "user" })
      process.stdout.write(!resumed.resumed ? `${resumed.reason}.\n` : !resumed.record ? "The damaged pause record was cleared; the team runs again.\n"
        : "Team resuming: the running NurelCode sends every paused task on from its last commit and tells main what was in flight (if NurelCode is not running, its next start does).\n")
      return
    }
    // The team's emergency stop: a registry being edited, or not JSON, gives the default wrap-up.
    const minutes = await readFile(filename, "utf8").then(JSON.parse).then((registry) => registry?.team?.wrapUpMinutes).catch(() => undefined)
    const paused = await pauseTeam(store, { reason: parsed.values.reason, by: "user", wrapUpMs: (Number.isSafeInteger(minutes) && minutes > 0 ? minutes : WRAP_UP_MINUTES) * 60000 })
    // What is in flight is recorded here too, so a team nothing runs is paused at once; a coder or
    // review still at work is the running NurelCode's to wind down.
    await createPauseController({ store, directory: store.workspace }).step().catch(() => undefined)
    process.stdout.write(`${paused.already ? "The team was already pausing or paused.\n" : ""}${formatPause(await readTeamPause(store))}`)
    return
  }
  // The project's test settings and what each test tier runs; needs no model registry or server.
  if (command === "testing") {
    if (!["show", "init", "trust", undefined].includes(target) || parsed.positionals.length > 2) throw new Error("Use testing show, testing init, testing trust, testing play or testing baseline")
    const { formatTesting, initTesting, resolveTesting, testingTrust, trustTesting } = await import("./test-tiers.js")
    // The user allows the commands of this content of .nurel/testing.json, shown first, in a terminal:
    // agent commands have already been refused, even when they have a terminal.
    if (target === "trust") {
      const trust = await testingTrust(workspace)
      if (trust.trusted) return void process.stdout.write(`Nothing to allow: ${path.join(workspace, ".nurel/testing.json")} ${trust.commands.length ? "is allowed as it is" : "runs no command"}.\n`)
      process.stdout.write(`${path.join(workspace, ".nurel/testing.json")} runs these commands in task checkouts, review checkouts and merge gates:\n${trust.commands.map((line) => `  ${line}\n`).join("")}`)
      if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("testing trust asks in a terminal, and this is none: the user runs it in a terminal of their own")
      const { createInterface } = await import("node:readline/promises")
      const terminal = createInterface({ input: process.stdin, output: process.stdout })
      if (!/^y(es)?$/i.test((await terminal.question("Allow NurelCode to run them? [y/N] ").catch(() => "").finally(() => terminal.close())).trim()))
        return void process.stdout.write("Not allowed; NurelCode runs none of them.\n")
      await trustTesting(workspace, trust.hash)
      // A gate that waited for these commands runs on the root's next pass.
      const { releaseGates } = await import("./team-gate-wait.js")
      await releaseGates(workspace)
      return void process.stdout.write("Allowed. A change to the file asks again.\n")
    }
    // The machine's team.test is only a fallback for the full suite, and its team.worktreeSetup for
    // the setup; a missing registry has neither.
    const team = await readFile(filename, "utf8").then((text) => JSON.parse(text).team ?? {}).catch(() => ({}))
    const registryTest = team.test ?? null
    if (target === "init") {
      const { releaseGates } = await import("./team-gate-wait.js")
      const created = await initTesting(workspace, { registryTest })
      await releaseGates(workspace)
      process.stdout.write(`Created ${created.file} from what was detected (${created.resolved.stacks.join(", ") || "nothing detected"}). Edit it, then share it with the project: git add -f ${path.relative(workspace, created.file)}\n`)
      return
    }
    process.stdout.write(formatTesting(await resolveTesting(workspace, { registryTest, registrySetup: team.worktreeSetup ?? null }), workspace))
    return
  }
  if (command === "team" && target === "prune") {
    if (parsed.positionals.length !== 2) throw new Error("Use team prune [--task ID] [--dry-run] [--delete-branches] [--json]")
    const { teamStore } = await import("./team-store.js")
    const { pruneTeamTasks } = await import("./team-cleanup.js")
    const { pruneWarmWorktrees } = await import("./team-warm.js")
    const store = await teamStore(workspace, { initialize: false }).catch((error) => { if (error.code === "ENOENT") return; throw error })
    // Pruning frees the disk: ended checkouts are removed rather than kept warm, and so are the
    // coders' warm worktrees (unless --task names one task).
    const results = store ? await pruneTeamTasks(store, { taskID: parsed.values.task, dryRun: parsed.values["dry-run"], deleteBranches: parsed.values["delete-branches"], park: false }) : []
    const warm = store && !parsed.values.task ? await pruneWarmWorktrees(store, { dryRun: parsed.values["dry-run"] }) : []
    if (parsed.values.json) process.stdout.write(`${JSON.stringify([...results, ...warm.map((result) => ({ warm: result.agent, directory: result.directory, status: result.status, ...(result.detail ? { detail: result.detail } : {}) }))], null, 2)}\n`)
    if (!parsed.values.json) {
      if (!results.length && !warm.length) process.stdout.write("No ended team tasks to prune.\n")
      for (const result of results) {
        process.stdout.write(`${result.taskID} · ${result.status}${result.detail ? ` · ${result.detail}` : ""}\n`)
        for (const rebase of result.rebases ?? []) process.stdout.write(result.dryRun ? `  would close private rebase ${rebase.id} at ${rebase.phase}${rebase.action === "restore" ? ", putting its branch back where the rebase started" : ""}\n` : `  ${rebase.detail}\n`)
        for (const checkout of result.worktrees ?? []) process.stdout.write(`  ${checkout.action === "remove" ? result.dryRun ? "would remove" : "removed"
          : checkout.action === "restore" ? `would put back at ${checkout.commit}, then check` : "absent"} ${checkout.directory}\n`)
        if (result.branch) process.stdout.write(`  branch ${result.dryRun && result.branch.action === "delete" ? "would delete" : result.branch.action} ${result.branch.ref}\n`)
      }
      for (const result of warm) process.stdout.write(`warm worktree of ${result.agent} · ${{ planned: "would remove", removed: "removed" }[result.status] ?? result.status} ${result.directory}${result.detail ? ` · ${result.detail}` : ""}\n`)
    }
    if ([...results, ...warm].some((result) => ["retained", "damaged"].includes(result.status))) process.exitCode = 1
    return
  }
  // Team records made in another folder, which nothing proves moved here, come here on the user's
  // word (src/team-rehome.js); a proven move needs no command. Needs no model registry or server.
  if (command === "team" && target === "rehome") {
    if (parsed.positionals.length !== 2) throw new Error("Use team rehome")
    const { rehomeTeam } = await import("./team-store.js")
    const from = await rehomeTeam(workspace).catch((error) => { if (error.code === "ENOENT") return null; throw error })
    process.stdout.write(from === null ? "No coding team has worked in this project yet, so there are no team records to bring here.\n"
      : from === undefined ? "The team records here were made in this folder; there is nothing to bring here.\n"
        : `Brought the team records here from ${from}, with their history; the team log notes the move.\n`)
    return
  }
  // The team's message and task timeline is plain files in the workspace.
  if (command === "team" && target === "log") {
    const { createTeamLogReader, formatTeamLog, pruneTeamLog } = await import("./team-log.js")
    const folder = path.join(workspace, ".nurel", "team")
    if (parsed.positionals[2] === "prune") {
      const keepDays = parsed.values["keep-days"] === undefined ? undefined : Number(parsed.values["keep-days"])
      const before = parsed.values.before
      if ((keepDays === undefined) === (before === undefined) || keepDays !== undefined && (!Number.isSafeInteger(keepDays) || keepDays < 0)
        || before !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(before)) throw new Error("Use team log prune --keep-days N or --before YYYY-MM-DD")
      const result = await pruneTeamLog(folder, { keepDays, before })
      process.stdout.write(`Removed ${result.removed.length} day${result.removed.length === 1 ? "" : "s"} of team log${result.removed.length ? ` (${result.removed[0]} to ${result.removed.at(-1)})` : ""}; ${result.kept} kept.\n`)
      return
    }
    if (parsed.positionals.length !== 2) throw new Error("Use team log [--task ID] [--since 2h|YYYY-MM-DD] [--full] [--json] [--follow] or team log prune")
    const since = sinceDate(parsed.values.since)
    const show = (entries) => { if (entries.length) process.stdout.write(`${parsed.values.json ? entries.map((entry) => JSON.stringify(entry)).join("\n") : formatTeamLog(entries, { full: parsed.values.full })}\n`) }
    const reader = createTeamLogReader(folder, { since, task: parsed.values.task })
    const initial = await reader.read()
    show(initial)
    if (!initial.length && !parsed.values.follow) process.stdout.write("No team messages or task changes logged yet.\n")
    // Read only appended bytes; timestamps neither identify nor order appends.
    while (parsed.values.follow) {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      show(await reader.read())
    }
    return
  }
  // Integration state belongs to the workspace; it needs no model registry.
  if (command === "team" && target === "reconcile") {
    const testGateFlag = ["test-gates", "test-gate"].find((key) => parsed.values[key] !== undefined)
    if (testGateFlag && (parsed.values.resolve !== undefined || ["lanes", "lane", "token"].some((key) => parsed.values[key] !== undefined)
      || parsed.values["test-gates"] && ["test-gate", "assume-stopped"].some((key) => parsed.values[key] !== undefined)))
      throw new Error("Choose test gate inspection/reset, generation lane recovery, or merge recovery")
    if (parsed.values["test-gate"] !== undefined && parsed.values["assume-stopped"] !== true)
      throw new Error("Test gate reset requires --test-gate ID --assume-stopped; inspect --test-gates first")
    const laneFlag = ["lanes", "lane", "token", ...(testGateFlag ? [] : ["assume-stopped"])].find((key) => parsed.values[key] !== undefined)
    if (laneFlag && (parsed.values.resolve !== undefined || parsed.values.lanes && ["lane", "token", "assume-stopped"].some((key) => parsed.values[key] !== undefined)))
      throw new Error("Choose --lanes, --lane with --token and --assume-stopped, or --resolve")
    if (laneFlag && !parsed.values.lanes && (!parsed.values.lane || parsed.values["assume-stopped"] !== true))
      throw new Error("Lane reset requires --lane KEY --token UUID --assume-stopped, and setting a damaged lane record aside --lane KEY --assume-stopped; inspect --lanes first")
    const available = "Main-checkout tools are available."
    const exists = await stat(path.join(workspace, ".nurel", "team")).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error })
    if (!exists) {
      if (parsed.values.lanes || parsed.values["test-gates"]) { process.stdout.write("[]\n"); return }
      if (testGateFlag) throw new Error("No test gate state exists in this workspace")
      if (laneFlag) throw new Error("No generation lane state exists in this workspace")
      process.stdout.write(`No integration is open. ${available}\n`); return
    }
    const { teamStore } = await import("./team-store.js")
    const store = await teamStore(workspace)
    if (testGateFlag) {
      const { inspectTestGates, resetTestGate } = await import("./team-test-gates.js")
      const result = parsed.values["test-gates"] ? await inspectTestGates(store)
        : await resetTestGate(store, { id: parsed.values["test-gate"], assumeStopped: parsed.values["assume-stopped"] })
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      return
    }
    if (laneFlag) {
      const { quarantinedLanes, resetGenerationLane, setAsideLane } = await import("./team-lane-command.js")
      // Without a token, the lane's damaged record is set aside.
      const result = parsed.values.lanes ? await quarantinedLanes(store)
        : parsed.values.token === undefined ? await setAsideLane(store, { lane: parsed.values.lane, assumeStopped: parsed.values["assume-stopped"] })
        : await resetGenerationLane(store, { lane: parsed.values.lane, token: parsed.values.token, assumeStopped: parsed.values["assume-stopped"] })
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      return
    }
    const { openIntegration, recoverIntegration, resolveIntegration } = await import("./team-integrate.js")
    if (parsed.values.resolve !== undefined) { process.stdout.write(`${(await resolveIntegration(store, parsed.values.resolve)).detail}\n${available}\n`); return }
    const result = await recoverIntegration(store, { explicit: true })
    if (!result) { process.stdout.write(`No integration is open. ${available}\n`); return }
    if (await openIntegration(store)) { process.stdout.write(`${result.detail}\n`); process.exitCode = 1; return }
    process.stdout.write(`Integration ${result.intentID} for ${result.taskID}: ${result.outcome}. ${available}\n`)
    return
  }
  if (command === "init") {
    if (!await createRegistry(filename)) throw new Error(`${filename} already exists; init never replaces it`)
    process.stdout.write(`Created ${filename}\n${NO_MAIN}\n`)
    return
  }
  if (command === "catalog" && parsed.positionals[2] === "refresh") {
    if (!target || parsed.positionals.length !== 3) throw new Error("Use catalog openrouter refresh [--reset]")
    const { refreshCatalog } = await import("./catalog.js")
    const result = await refreshCatalog(filename, target, fetch, Date.now(), { reset: parsed.values.reset })
    process.stdout.write(`${refreshLines(result).join("\n")}\n`)
    return
  }
  if (command === "catalog") {
    if (parsed.values.reset) throw new Error("--reset applies to catalog openrouter refresh")
    const { catalogCommand } = await import("./catalog.js")
    const importing = parsed.positionals[2] === "import"
    if (!target || (!importing && parsed.positionals.length !== 2) || (importing && parsed.positionals.length !== 4))
      throw new Error("Use catalog openrouter [FILTERS] or catalog openrouter import UPSTREAM_ID --alias NAME [--offer]")
    const result = await catalogCommand(filename, target, importing ? parsed.positionals[3] : undefined, parsed.values)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }
  const passthrough = delimiter < 0 ? [] : args.slice(delimiter + 1)
  // A headless run: the runtime's own run command, which answers one message and exits.
  const headless = command === "run" && passthrough[0] === cli.run({})[0]
  if (parsed.values.record !== undefined && !headless && command !== "tune") throw new Error("--record applies to a headless run: nurelcode run --record DIR -- run MESSAGE, and to tune")
  if (parsed.values.record?.length > 1 && command !== "tune") throw new Error("A run keeps one record: name one --record DIR")
  if ((parsed.values["run-minutes"] ?? parsed.values["outage-tries"]) !== undefined && !headless)
    throw new Error("--run-minutes and --outage-tries apply to a headless run: nurelcode run --run-minutes N -- run MESSAGE")
  // A headless run's wall-clock and outage ceilings, from its launch (src/headless-run.js runLimits).
  const limits = headless ? await import("./headless-run.js").then((module) => module.runLimits({ minutes: parsed.values["run-minutes"], outageTries: parsed.values["outage-tries"] })) : undefined
  // A launch of the terminal UI (not a runtime subcommand such as run) records its startup from here
  // (src/startup.js, nurelcode startup). In a terminal it shows NurelCode's loading screen at once
  // (src/launch-screen.js) until the runtime draws.
  // A host launch (src/host.js ensureHost spawns it, naming the record it publishes): the runtime serves
  // this project on loopback, detached from every terminal, for terminal UIs that attach to it.
  const hosting = command === "run" ? process.env[HOST_VARIABLE] : undefined
  // Meant for this launch alone: its runtime, its agents and a nurelcode they run never inherit it.
  delete process.env[HOST_VARIABLE]
  if (hosting && passthrough.length) throw new Error("A host launch runs NurelCode's server alone: nothing follows --")
  const terminalUi = command === "run" && !hosting && !/^[^-]/.test(passthrough[0] ?? "")
  if (terminalUi) {
    beginStartup({ workspace, terminal: Boolean(process.stdin.isTTY && process.stdout.isTTY) })
    startupMark("launcher", "cli loaded", { at: entered })
  }
  // A launch that only asks the runtime's help or version prints it and exits: it shows no loading
  // screen and starts no first-launch registry.
  const printOnly = passthrough.some((arg) => ["-h", "--help", "-v", ...cli.version()].includes(arg))
  const movedProject = command === "run" && !printOnly
    ? await import("./team-relocation.js").then((module) => module.prepareMovedLaunch(workspace, { sessionID: parsed.values.session, resume: parsed.values.continue, forwarded: passthrough })) : undefined
  // A launch of its own (a scripted run -c or -s ID) beside the host serving that session would write it too.
  const forwardedSession = cli.tuiSession(passthrough)
  if (command === "run" && !hosting && !printOnly && (resume || forwardedSession.resume || forwardedSession.session !== undefined))
    await import("./host.js").then((module) => module.refuseBesideHost(workspace, parsed.values.session ?? forwardedSession.session))
  const launchSession = forwardedSession.session ?? movedProject?.sessionID ?? parsed.values.session
  const screen = drawn ?? (terminalUi && !printOnly && process.stdin.isTTY && process.stdout.isTTY && process.env.TERM !== "dumb"
    ? await import("./launch-screen.js").then((module) => module.launchScreen({ workspace, sessionID: launchSession })).catch(() => undefined) : undefined)
  if (screen) startupMark("launcher", "launch screen", { at: screen.at })
  // A launch in a terminal without a main model to talk to opens the UI to add a model server
  // (src/ui/endpoint-dialog.jsx) and starts again on it; a first one, with no registry yet, starts
  // the registry init makes. Elsewhere, only the commands that set one up, or need none, work
  // without one, and a missing registry says how to set one up.
  const welcome = terminalUi && !parsed.values["no-status"] && process.stdin.isTTY && process.stdout.isTTY
  // A registry that cannot be used does not stop a launch: it runs on the registry's newest backup that
  // can be, which every process of this session then reads in its place, read only; without one, a
  // terminal opens the onboarding UI. Either way the launch says why (unusable, in its notes).
  const unusable = { error: undefined }
  // The registry as this project sees it: its own model choices over the shared registry.
  const loaded = await startupStep("launcher", "registry", () => loadRegistry(filename, workspace).catch(async (error) => {
    if (error.code === "EREGISTRY" && command === "run" && (error.backup || welcome && !printOnly)) {
      unusable.error = error
      if (!error.backup) return newRegistry()
      process.env[REGISTRY_BACKUP_VARIABLE] = `${filename}\n${error.backup}`
      return loadRegistry(filename, workspace)
    }
    if (error.code !== "ENOENT" || !welcome || printOnly) throw error
    await createRegistry(filename)
    return loadRegistry(filename, workspace)
  }))
  // Keys saved with nurelcode key set fill what this shell does not export.
  await startupStep("launcher", "keys", () => loadKeys(registryKeyNames(loaded)))
  let registry = command === "run" && parsed.values.agent ? (await import("./agents.js")).selectAgent(loaded, parsed.values.agent) : loaded
  const onboarding = welcome && needsMain(registry)
  if (registry.main === null && !onboarding && (!["list", "agents", "model", "discover", "agent", "activate", "deactivate", "models", "machine"].includes(command) || parsed.values["select-main"]))
    throw new Error(NO_MAIN)
  // Tune mode (src/tune-command.js): it reads the registry, and its editor uses a model with its key.
  if (command === "tune") {
    const { tuneCommand } = await import("./tune-command.js")
    await tuneCommand(parsed.positionals.slice(1), parsed.values, { registry, registryFile: filename, workspace })
    return
  }
  if (command === "compaction") {
    if (parsed.positionals.length > 2) throw new Error("Use compaction show or compaction set --auto on|off --reserve TOKENS|default")
    if (!target || target === "show") {
      process.stdout.write(`${JSON.stringify(compactionReport(registry), null, 2)}\n`)
      return
    }
    if (target !== "set") throw new Error("Use compaction show or compaction set --auto on|off --reserve TOKENS|default")
    const updated = await updateRegistry(filename, (current) => updateCompaction(current, parsed.values), { machine: true })
    process.stdout.write(`${JSON.stringify(compactionReport(updated), null, 2)}\nA running NurelCode applies it once nothing runs. Auto off disables threshold compaction; a provider overflow then also waits for /compact.\n`)
    return
  }
  if (command === "generation") {
    if (!target || target === "show") {
      // Its context strategy, and what its requests in the timing log and its coding tasks show of its
      // server's thinking continuity, reasoning, compactions and cache reuse (src/context-strategy.js).
      const { contextReport } = await import("./context-strategy.js")
      const { readTiming } = await import("./timing-log.js")
      const { existingStore } = await import("./live-config.js")
      const { readOutcomes } = await import("./team-outcomes.js")
      const entries = await readTiming(workspace, { days: 7, keep: (entry) => entry.kind === "model" }).catch(() => [])
      const store = await existingStore(workspace).catch(() => null)
      const outcomes = store ? await readOutcomes(store).catch(() => []) : []
      // The context limits read from the servers last time, as the next launch starts from them.
      const discovered = await cachedContexts(path.join(path.dirname(filename), "context-cache.json"), registry).catch(() => new Set())
      process.stdout.write(`${JSON.stringify({ ...generationReport(registry, parsed.positionals[2]), context: { ...contextReport(registry, parsed.positionals[2] ?? "main", entries, discovered, outcomes), days: 7 } }, null, 2)}\n`)
      return
    }
    if (target !== "set" || !parsed.positionals[2]) throw new Error("Use generation show [TARGET], generation set TARGET [OPTIONS] or generation guard-stops [--json]")
    const updated = await updateRegistry(filename, (current) => updateGeneration(current, parsed.positionals[2], parsed.values), { machine: true })
    process.stdout.write(`${JSON.stringify(generationReport(updated, parsed.positionals[2]), null, 2)}\nA running NurelCode applies it once nothing runs. Changing historical reasoning retention can require a full cache reread.\n`)
    return
  }
  if (command === "effort") {
    if (target === "verify") {
      process.stdout.write(`${JSON.stringify(await verifyEffort(registry, parsed.positionals[2]), null, 2)}\n`)
      return
    }
    if (!target || target === "show") {
      // Each level says whether this project chose it or it is the default.
      const own = (await projectChoices(filename, workspace)).own
      process.stdout.write(`${JSON.stringify(effortReport(registry, parsed.positionals[2]).map((row) => ({ ...row, choice: own.includes(`effort.${row.target}`) ? "this project" : "default" })), null, 2)}\n`)
      return
    }
    if (!["set", "reset"].includes(target) || !parsed.positionals[2] || (target === "set" && !parsed.positionals[3]))
      throw new Error("Use effort show [TARGET], effort set TARGET LEVEL, or effort reset TARGET")
    const role = parsed.positionals[2] === "main" ? "nurel" : parsed.positionals[2]
    const row = await updateEffort(filename, choiceScope(parsed.values, workspace, `effort.${role}`), parsed.positionals[2], target === "reset" ? "default" : parsed.positionals[3])
    process.stdout.write(`${await choiceWording(filename, workspace, `effort.${row.target}`, `${row.target === "nurel" ? "Main" : row.target}'s effort`, row.effective)} Applies on the next model request, including native agent turns.\n${row.prefixChanges ? "Changing this model's effort can force a reread of cached context.\n" : ""}`)
    return
  }
  if (command === "slots") {
    if (target !== "configure") throw new Error("Use slots configure --agent NAME, or slots configure --slots N")
    if (parsed.values.agent === undefined && parsed.values.slots !== undefined
      && parsed.values["agent-slot"] === undefined && parsed.values["main-slot"] === undefined) {
      const { configureSlotCount } = await import("./slots.js")
      await updateRegistry(filename, (current) => configureSlotCount(current, parsed.values.slots), { machine: true })
      process.stdout.write(`Recorded ${parsed.values.slots} slots on the main server. Pin an agent to one with slots configure --agent NAME --agent-slot ID. Restart nurelcode; verify with doctor.\n`)
      return
    }
    // Slots are the machine's: they change the defaults, and a project with its own model for the agent keeps it.
    const before = await loadRegistry(filename)
    const updated = await updateRegistry(filename, (current) => configureSlots(current, parsed.values.agent, parsed.values), { machine: true })
    const kept = keptChoices(before, updated)
    // The slots as saved: an omitted --main-slot keeps main's, an omitted --agent-slot takes the first free one.
    process.stdout.write(`Configured main slot ${resolveModel(updated, updated.main).model.slot} and ${parsed.values.agent} slot ${resolveModel(updated, updated.specialists[parsed.values.agent].model).model.slot}. Background delegation enabled. Restart nurelcode; verify with doctor.\n${kept ? `${kept}\n` : ""}`)
    return
  }
  if (command === "benchmark") {
    const { benchmarkAgent } = await import("./benchmark.js")
    const report = await benchmarkAgent(registry, filename, target, parsed.values)
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    if (report.error || report.results.some((item) => !item.success)) process.exitCode = 1
    return
  }
  if (command === "team") {
    if (!target || target === "show") {
      // Team settings main proposed in this workspace before project settings applied at once, decided
      // here or in /lessons. Only an existing ledger is read: loading one would create .nurel wherever this runs.
      const proposed = await access(path.join(workspace, ".nurel", "goal.json")).then(() => import("./goal.js"))
        .then(async (goal) => goal.settingProposals(await goal.loadGoal(workspace)), () => [])
      process.stdout.write(`${teamReport(registry)}${proposed.length ? `${["Proposed by main earlier, awaiting you:", ...proposed.flatMap((item) => [`  ${item.id} ${item.wording}`,
        `     Why: ${item.reason} · proposed by ${item.by}`, `     nurelcode team accept ${item.id} · nurelcode team reject ${item.id}`])].join("\n")}\n` : ""}`)
      return
    }
    if (["accept", "reject"].includes(target)) {
      if (!parsed.positionals[2] || parsed.positionals.length > 3) throw new Error("Use team accept PROPOSAL or team reject PROPOSAL [--reason TEXT]")
      const { decideProposal } = await import("./goal.js")
      const { settingWording } = await import("./setting-proposals.js")
      const proposal = await decideProposal(workspace, parsed.positionals[2], { accept: target === "accept", by: "user", reason: parsed.values.reason, kind: "setting", registry: filename })
      process.stdout.write(proposal.status === "superseded" ? `${proposal.id} was not applied: ${proposal.decision}. The settings are unchanged.\n`
        : target === "accept" ? `Accepted ${proposal.id}: ${settingWording(proposal.payload)}. New tasks use it; running tasks keep the settings they started with.\n\n${teamReport(await loadRegistry(filename, workspace))}`
        : `Rejected ${proposal.id}. The team settings are unchanged.\n`)
      return
    }
    if (target !== "set") throw new Error("Use team show, team set [OPTIONS], team accept|reject PROPOSAL or team reconcile [--resolve ID]")
    const updated = await updateRegistry(filename, (current) => updateTeam(current, parsed.values), { machine: true })
    process.stdout.write(`Updated team settings. Coders use them for new tasks; restart for reviewer changes.\n\n${teamReport(updated)}`)
    return
  }
  if (command === "machine") {
    if (target && !["show", "set"].includes(target) || parsed.positionals.length > 2) throw new Error("Use machine show, or machine set --upload-limit-mb MB|default --heavy-slots N|default --nice N|default --wait-ms MS|default --heavy PATTERN")
    const { machinePool } = await import("./machine-pool.js")
    const { wslNotice } = await import("./supported-platform.js")
    process.stdout.write(wslNotice(workspace))
    const updated = target === "set" ? await updateRegistry(filename, (current) => updateMachine(current, parsed.values), { machine: true }) : registry
    process.stdout.write(`${target === "set" ? "Updated machine settings. Every NurelCode session on this machine applies them to its next command.\n\n" : ""}${machineReport(updated, await machinePool({ registry: filename }).inspect())}`)
    return
  }
  if (command === "agent") {
    const name = parsed.positionals[2]
    if (!["add", "select", "remove", "update"].includes(target)) throw new Error("Use agent add, select, update, or remove NAME")
    const { addAgent, selectAgent, removeAgent, updateAgent } = await import("./agents.js")
    // Which agent is selected, and an agent's model, are this project's choices; the agents are every project's.
    const key = target === "select" ? "defaultAgent" : `specialists.${name}.model`
    const updated = await updateRegistry(filename, async (current) => target === "add" ? addAgent(current, name, parsed.values)
      : target === "select" ? selectAgent(current, name)
        : target === "remove" ? removeAgent(current, name) : updateAgent(current, name, parsed.values), choiceScope(parsed.values, workspace, key))
    const action = { add: "Added", select: "Selected", remove: "Removed", update: "Updated" }[target]
    const placed = target === "update" && parsed.values.model && updated.specialists[name].model !== parsed.values.model
      ? ` ${parsed.values.model}'s slot is taken, so it uses ${updated.specialists[name].model} (slot ${resolveModel(updated, updated.specialists[name].model).model.slot}).` : ""
    const chosen = target === "select" ? ` ${await choiceWording(filename, workspace, key, "The selected agent", name)}`
      : target === "update" && parsed.values.model ? ` ${await choiceWording(filename, workspace, key, `${name}'s model`, updated.specialists[name].model)}` : ""
    const routing = ["specialties", "assignment", "learning"].some((key) => parsed.values[key] !== undefined)
    process.stdout.write(`${action} ${name}.${placed}${chosen}${parsed.values.steps !== undefined ? ` Turn budget: ${updated.specialists[name].steps} model turns.` : ""}${target === "remove" && registry.defaultAgent === name ? " Selected agent reset to nurel." : ""} ${routing ? "Coder routing applies to new tasks across projects." : "Restart the workflow session to apply."}\n`)
    return
  }
  if (command === "model") {
    if (!["select", "offer", "withdraw", "vision", "strengths"].includes(target)) throw new Error("Use model select|offer|withdraw|vision|strengths PROVIDER/ALIAS")
    const { offerModel, selectModel, setStrengths } = await import("./agents.js")
    const reference = parsed.positionals[2]
    if (target === "strengths") {
      const tags = parsed.positionals.slice(3)
      if (parsed.values.show && tags.length) throw new Error("Use model strengths PROVIDER/ALIAS --show, or give tags without --show")
      if (parsed.values.show) {
        const strengths = modelStrengths(resolveModel(registry, reference, false))
        process.stdout.write(`${reference}: ${strengths.length ? strengths.join(", ") : "no strengths set"}\n`)
        return
      }
      const saved = { backup: undefined }
      const updated = await updateRegistry(filename, async (current) => {
        const next = setStrengths(current, reference, tags)
        saved.backup = await backupRegistry(filename, "model-strengths")
        return next
      }, { machine: true })
      const strengths = modelStrengths(resolveModel(updated, reference, false))
      process.stdout.write(`${strengths.length ? `${reference} is good for: ${strengths.join(", ")}.` : `Cleared the strengths of ${reference}.`} Restart the workflow session to apply.\nBackup of the previous registry: ${saved.backup}\n`)
      return
    }
    if (target === "vision") {
      const mode = parsed.positionals[3] ?? "show"
      if (!["on", "off", "show"].includes(mode) || parsed.positionals.length > 4) throw new Error("Use model vision PROVIDER/ALIAS on|off|show")
      const updated = mode === "show" ? registry : await updateRegistry(filename, (current) => setVision(current, reference, mode === "on"), { machine: true })
      const report = visionReport(updated, reference)
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
      if (mode !== "show") process.stdout.write(`Native image input ${mode} for ${report.aliases.join(", ")}. A running NurelCode applies it once nothing runs; use a new session when changing image mode to preserve earlier history.\n`)
      return
    }
    if (target === "select") {
      await updateRegistry(filename, (current) => selectModel(current, reference), choiceScope(parsed.values, workspace, "main"))
      process.stdout.write(`${await choiceWording(filename, workspace, "main", "Main", reference)} Restart the workflow session to apply.\n`)
      return
    }
    await updateRegistry(filename, (current) => offerModel(current, reference, target === "offer"), { machine: true })
    process.stdout.write(target === "offer"
      ? `Offered ${reference}. Restart once; after that main (/models) and messages can switch to it during a session.\n`
      : `Withdrew ${reference}. Restart to remove it from the model list.\n`)
    return
  }
  if (command === "context") {
    if (target && !Object.hasOwn(registry.providers, target)) throw new Error(`Unknown provider: ${target}`)
    const before = structuredClone(registry)
    const results = await syncContext(registry, target)
    process.stdout.write(`${JSON.stringify(results, null, 2)}\n`)
    // Apply only the limits read from each server, and only if nothing that read depended
    // on (endpoint, model, slot, context or output settings) changed in the meantime.
    if (parsed.values.save) await updateRegistry(filename, (current) => {
      for (const result of results.filter((item) => !item.error && !item.source.startsWith("configured"))) {
        const [providerID, alias] = result.model.split("/")
        if (readIdentity(current, providerID, alias) !== readIdentity(before, providerID, alias))
          throw new Error(`${result.model} changed while its context was read; run context again`)
        const read = registry.providers[providerID].models[alias]
        current.providers[providerID].models[alias].context = read.context
        if (read.serverOutput !== undefined) current.providers[providerID].models[alias].serverOutput = read.serverOutput
      }
      return current
    }, { machine: true })
    if (results.some((item) => item.error)) process.exitCode = 1
    return
  }
  if (command === "routing") {
    const { updateRouting } = await import("./catalog.js")
    const named = parsed.positionals[2]
    if (target === "show" && parsed.positionals.length <= 3) {
      const shown = Object.entries(registry.providers).filter(([id, provider]) => provider.kind === "openrouter" && (!named || named === id || named.startsWith(`${id}/`)))
        .map(([id, provider]) => ({ provider: id, ...(provider.routing ? { routing: provider.routing } : {}),
          models: Object.fromEntries(Object.entries(provider.models).filter(([alias]) => !named?.includes("/") || named === `${id}/${alias}`)
            .map(([alias, model]) => [alias, { id: model.id, ...routingOptions(provider, model) }])) }))
      process.stdout.write(`${JSON.stringify(shown, null, 2)}\n`)
      return
    }
    if (target !== "set" || !named || parsed.positionals.length !== 3) throw new Error("Use routing show [PROVIDER[/ALIAS]] or routing set PROVIDER[/ALIAS] [OPTIONS]; see routing -h")
    const saved = await updateRegistry(filename, (current) => updateRouting(current, named, parsed.values), { machine: true })
    const split = named.indexOf("/")
    const provider = saved.providers[split < 0 ? named : named.slice(0, split)]
    process.stdout.write(`${JSON.stringify(split < 0 ? { provider: named, routing: provider.routing ?? {} }
      : { model: named, ...routingOptions(provider, provider.models[named.slice(split + 1)]) }, null, 2)}\nLaunches send it with every request to the model; a running NurelCode sends it from its next start or reload.\n`)
    return
  }
  if (command === "models") {
    if (target !== "sync" || parsed.positionals.length !== 2) throw new Error("Use models sync [--catalog]")
    const { syncModels, describeModelChange, describeAmbiguous, describeRefused } = await import("./model-sync.js")
    const result = await syncModels({ filename })
    // --catalog: OpenRouter's models too, from its public catalogue (src/catalog.js refreshCatalog).
    const { refreshCatalog } = await import("./catalog.js")
    const catalogs = parsed.values.catalog ? await Object.entries(registry.providers).filter(([, provider]) => provider.kind === "openrouter" && Object.keys(provider.models).length)
      .reduce(async (done, [id]) => [...await done, ...await refreshCatalog(filename, id).then(refreshLines, (error) => [`${id}: not refreshed (${error.message})`])], Promise.resolve([])) : []
    const lines = [...result.updates.map(describeModelChange), ...result.ambiguous.map(describeAmbiguous), ...result.refused.map(describeRefused),
      ...result.unreachable.map((item) => `${item.provider}: not checked (${item.error})`), ...catalogs.filter((line) => !line.startsWith("Every "))]
    process.stdout.write(`${lines.length ? lines.join("\n") : "Every model matches what its server serves."}\n${result.backup ? `Backup of the previous registry: ${result.backup}\n` : ""}`)
    if (result.ambiguous.length || result.refused.length) process.exitCode = 1
    return
  }
  if (command === "discover") {
    if (!Object.hasOwn(registry.providers, target ?? "")) throw new Error(`Unknown provider: ${target}`)
    const inventory = await discover(registry.providers[target])
    process.stdout.write(`${JSON.stringify(inventory, null, 2)}\n`)
    if (parsed.values["select-main"]) {
      const main = resolveModel(registry, registry.main, false)
      if (main.providerID !== target) throw new Error("Selected provider is not the main model's provider")
      if (inventory.length !== 1 || !inventory[0].id) throw new Error("Expected exactly one advertised model; set the main upstream id manually")
      // Apply the discovered ID only to the same main model on the same server, unchanged since discovery.
      await updateRegistry(filename, (current) => {
        // The protocol (kind) and credentials (apiKeyEnv) decide which catalog answered, too.
        const identity = (selected) => JSON.stringify([selected.providerID, selected.alias, selected.provider.baseURL, selected.provider.kind, selected.provider.apiKeyEnv, selected.model.id])
        if (identity(resolveModel(current, current.main, false)) !== identity(main))
          throw new Error("The main model or its server changed during discovery; run discover again")
        setMainModelID(current, inventory[0].id)
        return current
      }, { workspace })
      process.stdout.write(`Selected ${inventory[0].id} for ${registry.main}\n`)
    }
    return
  }
  if (command === "list" || command === "agents") {
    // Each choice says whether this project made it or follows the default, and a saved choice that
    // could not apply says so.
    const choices = await projectChoices(filename, workspace)
    const whose = (key) => choices.own.includes(key) ? " (this project)" : " (default)"
    const main = registry.main === null ? undefined : resolveModel(registry, registry.main, false)
    process.stdout.write(`${main ? `Main: ${registry.main}${whose("main")}  ${main.provider.baseURL}${main.model.slot !== undefined ? `  slot ${main.model.slot}` : ""}` : "Main: none yet; add a model server with nurelcode endpoint add URL --main"}\nSelected agent: ${registry.defaultAgent ?? "nurel"}${whose("defaultAgent")}\n`)
    for (const [id, item] of Object.entries(registry.specialists)) {
      const selected = item.model && resolveModel(registry, item.model, false)
      process.stdout.write(`${item.enabled ? "on " : "off"}  ${id.padEnd(20)} ${item.kind.padEnd(7)} ${item.model ?? "unselected"}${item.model ? whose(`specialists.${id}.model`) : ""}${selected ? `  ${selected.provider.baseURL}${selected.model.slot !== undefined ? `  slot ${selected.model.slot}` : ""}` : ""}${item.background ? "  background available" : ""}\n`)
    }
    for (const problem of choices.problems) process.stdout.write(`${problem}\n`)
    return
  }
  if (command === "activate" || command === "deactivate") {
    const updated = await updateRegistry(filename, (current) => {
      if (!Object.hasOwn(current.specialists, target ?? "")) throw new Error(`Unknown specialist: ${target}`)
      const specialist = current.specialists[target]
      if (parsed.values.model) specialist.model = parsed.values.model
      specialist.enabled = command === "activate"
      if (command !== "activate" || !specialist.model) return current
      // Its slot may have been handed to another agent while it was off.
      const placed = placeAgent(current, target, specialist.model)
      placed.registry.specialists[target].model = placed.reference
      return placed.registry
    }, { workspace })
    process.stdout.write(`${target}: ${command === "activate" ? `enabled on ${updated.specialists[target].model ?? "no model"}` : "disabled"}. Restart the workflow session to apply.\n`)
    return
  }
  // In a terminal the TUI comes up at once with the registry as it is and the context limits read
  // last time, and the checks run beside it, shown in the TUI as they finish. A scripted launch
  // (no terminal, or a runtime subcommand such as run) and one without the workflow UI, which has
  // nowhere to show them, check first as before.
  // A host's attached terminal UIs show its checks the same way, for as long as it runs.
  const connector = command === "run" && !parsed.values["skip-checks"] && !parsed.values["no-status"] && !onboarding
    && (hosting || process.stdin.isTTY && process.stdout.isTTY && !/^[^-]/.test(passthrough[0] ?? "")) ? await import("./connector.js") : undefined
  // The record the TUI shows the checks from, starting with every agent connecting. A workspace
  // that cannot hold it checks first instead.
  const connection = connector && await startupStep("launcher", "connection record", () => connector.connectionFile(workspace).then(async (file) => {
    const { connectionRecord } = await import("./connect-status.js")
    const record = connectionRecord(connector.connectionAgents(registry), { servers: connector.connectionServers(registry) })
    const publish = connector.connectionPublisher(file)
    await publish(record)
    return { file, record, publish, stop: new AbortController() }
  }, () => undefined))
  const checked = command === "doctor" || (command === "run" && !parsed.values["skip-checks"] && !connection && !onboarding)
  // What the checks and the context read found, for a headless run's record (--record).
  const evidence = { checks: [], limits: [] }
  // Which plugins are ready shapes the launch's configuration (src/plugins/catalog.js). One backed by a
  // Nurel Connect role is judged from the gateway's last cached connect document.
  // A launch with the TUI never waits for a gateway, and its checks read
  // the document again in the background (a change then applies at the runtime's next reload, below).
  // A checked launch has read the gateways first.
  // The launcher's capability discovery and the runtime need the same cache
  // scope, including when starting a new project from another project's shell.
  const { projectScope } = await import("./project-scope.js")
  const scope = command === "run" ? await projectScope(workspace, process.env, true) : undefined
  if (scope) process.env.NUREL_PROJECT_SCOPE = scope.id
  const connectCache = import("./nurel-connect.js").then((module) => module.useConnectCache(path.join(path.dirname(filename), "connect-cache.json"))).catch(() => {})
  const plugins = connection ? connectCache.then(() => import("./plugins/catalog.js")).then((module) => module.readyPlugins({ registry: filename, workspace, cached: true })) : undefined
  void plugins?.catch(() => {})
  const unavailable = []
  const executable = runtimeExecutable(parsed.values.runtime ?? parsed.values.opencode)
  const versionCache = path.join(path.dirname(filename), "runtime-version.json")
  // Reading the version spawns the runtime (once per build of it); overlap it with the network checks.
  const version = runtimeVersion(executable, versionCache)
  const runtime = command === "doctor" ? version.then((value) => runtimeNotice(value, executable)) : Promise.resolve(undefined)
  // Where the checks' and context limits' JSON goes: standard output for doctor, config and scripts
  // reading it; in a terminal a launch says only what went wrong, in plain lines. A runtime subcommand's
  // (a headless run's) standard output is the runtime's alone, the event stream a line parser reads and
  // its record's transcript, so the JSON goes to standard error there.
  const report = ["doctor", "config"].includes(command) || !process.stdout.isTTY && !/^[^-]/.test(passthrough[0] ?? "") ? process.stdout
    : process.stdout.isTTY ? undefined : process.stderr
  if (checked) {
    // Random smoke prompts would evict a pinned conversation's prefix cache.
    const pinned = [registry.main, ...Object.values(registry.specialists).filter((item) => item.enabled).map((item) => item.model)]
      .some((reference) => resolveModel(registry, reference, false).model.slot !== undefined)
    // A run whose registry file, project, --agent, --probe and keys are as they were when a run's checks
    // all passed, within five minutes, runs on those checks instead of probing every model one by one
    // again: a script's headless runs follow one another. doctor always checks.
    const checkCache = path.join(path.dirname(filename), "check-cache.json")
    const fingerprint = async () => createHash("sha256").update(JSON.stringify([await readFile(filename, "utf8").catch(() => ""), process.env[REGISTRY_BACKUP_VARIABLE] ?? "",
      workspace, parsed.values.agent ?? "", Boolean(parsed.values.probe), registryKeyNames(registry).map((name) => process.env[name] ?? "")])).digest("hex")
    const reused = command === "run" && !parsed.values.probe ? await readFile(checkCache, "utf8").then(JSON.parse).then(async (saved) => saved.fingerprint === await fingerprint()
      && Date.now() - saved.at >= 0 && Date.now() - saved.at < 5 * 60000 && Array.isArray(saved.results) ? saved : undefined, () => undefined) : undefined
    if (reused) process.stderr.write(`Model checks from ${Math.round((Date.now() - reused.at) / 1000)} s ago reused; nurelcode doctor checks again.\n`)
    // Launches wait out a loading server; doctor reports its state immediately.
    screen?.status("connecting to models…")
    const waited = command === "run" && !reused && await waitForLoading(registry, (message, first) => {
      if (screen) screen.status(message)
      else if (process.stderr.isTTY) process.stderr.write(`\r${message}\x1b[K`)
      else if (first) process.stderr.write(`${message}\n`)
    })
    if (waited && process.stderr.isTTY && !screen) process.stderr.write("\n")
    const results = reused?.results ?? await startupStep("launcher", "model checks", () => doctor(registry, parsed.values.probe ? true : command === "run" && !pinned ? "unmetered" : false))
    evidence.checks = results
    report?.write(`${JSON.stringify(results, null, 2)}\n`)
    // Record advertised effort levels, image evidence, thinking caps, what showed a model thinks and
    // its probed thinking dialect; image input is never auto-enabled. Optional: a registry that cannot
    // be saved (one a command must repair first) launches without them, and says why.
    const learned = reused ? [] : results.filter((item) => item.effort || item.vision || item.thinking || item.reasoning || item.dialect)
    if (command === "run" && learned.length)
      // Facts about models, which every project shares; this project's view comes back for the launch.
      registry = await updateRegistry(filename, (current) => recordDialect(recordReasoning(recordThinking(recordVision(recordEffort(current, learned.filter((item) => item.effort)), learned.filter((item) => item.vision)),
        learned.filter((item) => item.thinking)), learned.filter((item) => item.reasoning)), learned.filter((item) => item.dialect)), { workspace }).catch((error) => {
        unavailable.push({ group: "models", text: `Model capabilities for ${learned.map((item) => item.model).join(", ")} were not recorded: ${error.message}` })
        return registry
      })
    const warning = await runtime
    if (warning) process.stderr.write(`${warning}\n`)
    // Doctor's health: program starts timed now and this project's merge gate, beside the JSON
    // results on standard output, so scripts still read those alone.
    if (command === "doctor") {
      // A NODE_OPTIONS flag that breaks fetch, which the launcher removed (src/node-options.js).
      const { nodeOptionsHealth } = await import("./node-options.js")
      const { wslNotice } = await import("./supported-platform.js")
      process.stderr.write(wslNotice(workspace))
      process.stderr.write(nodeOptionsHealth())
      const { measureStarts, startCostWarning, startTargets } = await import("./start-cost.js")
      const { formatHealth, gateHealth } = await import("./team-gate-watch.js")
      const { teamStore } = await import("./team-store.js")
      const starts = await measureStarts(await startTargets())
      const store = await teamStore(workspace, { initialize: false }).catch(() => undefined)
      process.stderr.write(formatHealth({ starts, gate: store && await gateHealth(store).catch(() => undefined) }))
      // Runtime strings NurelCode no longer recognised in this project's summaries (src/runtime-drift.js).
      const { readRuntimeDrift, runtimeDriftLines } = await import("./runtime-drift.js")
      for (const line of runtimeDriftLines(await readRuntimeDrift(workspace))) process.stderr.write(`${line}\n`)
      // NurelCode plugins that failed in the runtime lately, which the runtime itself never says (src/runtime-log.js).
      const { recentPluginFailures } = await import("./runtime-log.js")
      const failures = await recentPluginFailures().catch(() => undefined)
      if (failures) process.stderr.write(`Plugin failures: ${failures.count} logged in the last day; the latest: ${failures.latest} (see ${failures.file})\n`)
      // What the runtime's shared folders still hold from other versions, which NurelCode's runtime ignores.
      const { staleRuntimeState } = await import("./runtime-folders.js")
      process.stderr.write(await staleRuntimeState(process.env, registry).catch(() => ""))
      // Whether the runtime's own text says NurelCode, and what it still says otherwise (src/runtime-brand.js).
      const { brandHealth } = await import("./runtime-brand.js")
      process.stderr.write(await brandHealth(PRIVATE_RUNTIME, executable).catch(() => ""))
      // Which ripgrep the runtime's file search runs, and whether a launch would have to download it.
      const { inspectRipgrep, ripgrepNotice } = await import("./ripgrep.js")
      process.stderr.write(`${ripgrepNotice(await inspectRipgrep())}\n`)
      // NurelCode's runtimes and hosts nothing started any more, with how to stop them.
      const { strayProcesses } = await import("./runtime-leftovers.js")
      process.stderr.write(await strayProcesses().catch(() => ""))
      const { companionHealth, companionLink } = await import("./companion.js")
      const companion = companionLink({ hello: () => ({ role: "probe" }) })
      process.stderr.write(companionHealth(await companion.start().catch(() => undefined)))
      companion.close()
      // A LaunchAgent that cannot start the companion any more (its Node.js removed by an upgrade)
      // fails at every login, quietly: doctor says so.
      if (process.platform === "darwin") {
        const { agentProblem } = await import("./companion-install.js")
        const problem = await agentProblem().catch(() => undefined)
        if (problem) process.stderr.write(`Mac companion at login: ${problem}; nurelcode companion install starts it again\n`)
      }
      // Whose name NurelCode's commits carry here: the user's, or NurelCode's where git has none.
      const { gitIdentity, identityHealth } = await import("./git-identity.js")
      process.stderr.write(await gitIdentity(workspace).then(identityHealth, () => ""))
      // When a launch's session tidying last deleted, or that it failed and why (src/session-hygiene-plugin.js).
      process.stderr.write(await import("./sessions.js").then((module) => module.tidyHealth(process.env)).catch(() => ""))
      const slow = startCostWarning(starts)
      if (slow) process.stderr.write(`${slow}\n`)
    }
    const { checkWarnings, fallbackMain, unusable } = await import("./launch-choice.js")
    const blocking = unusable(results)
    // Kept for the runs that follow only when every check passed: a failure is checked again next time.
    // Optional, as the registry's folder may be read only.
    if (command === "run" && !reused && !blocking.length)
      await writeFile(checkCache, `${JSON.stringify({ fingerprint: await fingerprint(), at: Date.now(), results })}\n`, { mode: 0o600 }).catch(() => {})
    if (blocking.length && command === "doctor") {
      process.stderr.write(`Checks failed: ${blocking.map((item) => `${item.model}: ${item.error}`).join("; ")}\nFix or start the server, then retry.\n`)
      process.exitCode = 1
      return
    }
    // A launch never stops on an unreachable server: the session can change models and
    // settings from inside, which a stopped launch cannot.
    // Main's model failing never stops or questions a launch: this launch takes the best model that
    // answers instead, and the registry keeps main, so the next launch uses it again once it is back.
    const failed = blocking.find((item) => item.model === registry.main)
    if (failed) {
      // A candidate server is asked once, briefly: a stale endpoint must not look like a way out.
      const probe = (provider) => discover(provider, process.env, timedFetch(fetch, 2500))
        .then((models) => models.map((model) => model.id), () => undefined)
      const chosen = await fallbackMain({ registry, results, probe })
      unavailable.push(chosen ? { group: "models", text: `${registry.main} cannot be used (${failed.error}); this launch uses ${chosen} as main. ${registry.main} stays main for later launches.`, fix: "Choose another with /models or nurelcode model select." }
        : { group: "models", text: `${registry.main} cannot be used (${failed.error}) and no other configured model answered. Launching anyway; the session can still change models.` })
      if (chosen) registry = (await import("./agents.js")).selectModel(registry, chosen)
    }
    // Keep a slot allocation doctor verified even if the later context read fails.
    for (const item of results.filter((item) => item.allocated)) {
      const model = resolveModel(registry, item.model, false).model
      model.context = Math.min(model.context, item.allocated)
    }
    unavailable.push(...checkWarnings(registry, results))
    if (command === "doctor") return
  }
  if (command === "config" || command === "run") {
    // Limits read from the servers last time, kept next to the registry for the next launch.
    const contextCache = path.join(path.dirname(filename), "context-cache.json")
    const discovered = connection ? await startupStep("launcher", "context cache", () => cachedContexts(contextCache, registry)) : new Set()
    if (checked) {
      const limits = await startupStep("launcher", "context read", () => syncContext(registry, undefined, process.env, fetch, { loadMain: headless && !parsed.values.agent }))
      evidence.limits = limits
      for (const item of limits) if (!item.error) discovered.add(item.model)
      report?.write(`${JSON.stringify(limits, null, 2)}\n`)
      await saveContexts(contextCache, registry, limits).catch(() => {})
    }
    const { applyReaFeature } = await import("./rea-config.js")
    // The plugins ready now shape the configuration; a gateway's answer comes before the lock below.
    const ready = onboarding ? [] : await startupStep("launcher", "plugins", () => plugins ?? connectCache.then(() => import("./plugins/catalog.js")).then((module) => module.readyPlugins({ registry: filename, workspace })))
    // The team's record by model for main's capability card, read once here so a reload repeats it
    // and the prompt stays the same for the session; it never holds the launch up (src/team-outcomes.js).
    const learned = onboarding || !Object.values(registry.specialists).some((item) => item.enabled && item.kind === "agent" && item.role === "coder") ? undefined
      : await startupStep("launcher", "team record", () => import("./team-outcomes.js").then((module) => module.launchRecord(workspace, { registry }))).catch(() => undefined)
    // The overlays nurelcode tune adopted for the models this launch runs (src/tuning.js), read once
    // here, as a reload reads them again; one that cannot be applied is left out and said below.
    const tuning = onboarding ? { overlays: {}, problems: [] } : await startupStep("launcher", "tuning", () => import("./tuning.js").then((module) => module.loadTuning(filename, registry)))
      .catch((error) => ({ overlays: {}, problems: [`Tuning overlays were not read: ${error.message}`] }))
    // Tuning suggested since the user last heard (src/tune-triggers.js): a model a role started to use
    // is found here, against the registry as it is; each suggestion is said once, with the launch's warnings.
    const suggested = onboarding || command !== "run" ? [] : await startupStep("launcher", "tuning triggers", async () => {
      const { checkConnectTriggers, markSuggestions, suggestionNotice } = await import("./tune-triggers.js")
      const { adoptionNotices } = await import("./tune-triggers.js")
      const fresh = (await checkConnectTriggers(filename, registry)).filter((item) => !item.notified)
      if (fresh.length) await markSuggestions(filename, fresh.map((item) => item.model), "notified")
      // Overlays adopted since the user last heard (by a tune the idle policy ran), with their undo.
      return [...await adoptionNotices(filename), ...fresh.map((item) => suggestionNotice(item, registry))]
    }).catch(() => [])
    // The runtime installation lock covers its selection, then its spawn (admit), not the preparation
    // between them (src/runtime.js withRuntimeLaunch): concurrent launches prepare side by side.
    // The long model and context checks above, and network waits, run before taking that lock.
    const locking = Date.now()
    const launch = async (failedUpgrade, selected = executable, database, runtimeData, admit = async () => () => {}) => {
      // How long the runtime's install lock and a check or upgrade of the runtime held the launch.
      startupMark("launcher", "runtime lock", { at: locking, ms: Date.now() - locking })
      // The configuration and the runtime's environment follow what this runtime does.
      const actualVersion = await startupStep("launcher", "runtime version", () => runtimeVersion(selected, versionCache))
      if (command === "run") requireRuntimeLaunch(actualVersion)
      useRuntime(actualVersion)
      const runtime = checked && !failedUpgrade ? runtimeNotice(actualVersion, selected) : undefined
      if (failedUpgrade || runtime) process.stderr.write(`${failedUpgrade || runtime}\n`)
      // What this launch runs differently from the registry as saved, which a reload repeats: its --agent,
      // a main it took instead of an unusable saved one (the only change to main above), allow-all,
      // whether it runs one message headless (the runtime's run subcommand), which nobody answers, and
      // whether it runs NurelCode's terminal UI, where every model choice goes through NurelCode: its own,
      // or a host's, which serves the terminal UIs that attach to it.
      const headlessCommandDigest = command === "run" && passthrough[0] === cli.run({})[0]
        ? await import("./headless-run.js").then((module) => module.headlessCommandDigest(passthrough)) : undefined
      const baseConfig = onboarding ? onboardingConfig() : buildConfig(registry, filename, workspace, process.env, discovered, {
        ...(command === "run" && parsed.values.agent ? { agent: parsed.values.agent } : {}),
        ...(registry.main !== loaded.main ? { fallback: { saved: loaded.main, used: registry.main } } : {}),
        ...(allowAll ? { allowAll: true } : {}),
        ...(skipping ? { skip: true } : {}),
        ...(["run", "config"].includes(command) && passthrough[0] === cli.run({})[0]
          ? { headless: true, ...(headlessCommandDigest ? { headlessCommandDigest } : {}),
            ...limits ? { runWindow: { until: limits.until, minutes: limits.minutes, explicit: parsed.values["run-minutes"] !== undefined } } : {} } : {}),
        ...(terminalUi || hosting ? { terminal: true } : {}),
        ...(learned && Object.keys(learned).length ? { learned } : {}) }, ready, tuning.overlays)
      const config = onboarding ? baseConfig : await startupStep("launcher", "rea", () => applyReaFeature(baseConfig, registry, workspace)).catch((error) => {
        process.stderr.write(`REA unavailable: ${error.message}\nContinuing with the normal harness; use rea show or rea disable to review project settings.\n`)
        return baseConfig
      })
      if (command === "config") { process.stdout.write(`${JSON.stringify(config, null, 2)}\n`); return }
      // Why this launch keeps NurelCode's sessions in the runtime's shared database, and its data in the
      // runtime's shared folder (withRuntimeLaunch).
      for (const line of [database, runtimeData].filter(Boolean)) process.stderr.write(`${line}\n`)
      // What a runtime that ended abruptly left (src/runtime-leftovers.js): its stale locks are cleared
      // before this runtime starts, beside the steps below. This launcher's start, with its pid, is what
      // the runtime watches to end with it (src/launcher-plugin.js).
      const leftovers = import("./runtime-leftovers.js")
      const cleared = leftovers.then((module) => startupStep("launcher", "runtime locks", () => module.clearStaleLocks())).catch(() => [])
      const temporary = process.env.BUN_TMPDIR ? Promise.resolve(undefined) : leftovers.then((module) => module.runtimeTemp()).catch(() => undefined)
      // What launches that crashed or were killed left in the temporary folders, in the background.
      void leftovers.then((module) => module.sweepLaunchLeftovers([tmpdir(), ...hosting ? [path.dirname(hosting)] : []])).then((removed) => {
        if (removed) startupMark("launcher", `removed ${removed} temporary file${removed === 1 ? "" : "s"} of launches that ended abruptly`)
      }).catch(() => {})
      // The days of the workspace's timing and team logs past what is kept go, in the background:
      // nurelcode timing reads 90 days at most, and the team's log keeps as many.
      void import("./timing-log.js").then((module) => module.pruneTiming(workspace)).catch(() => {})
      void import("./team-log.js").then((module) => module.pruneTeamLog(path.join(workspace, ".nurel", "team"), { keepDays: 90 })).catch(() => {})
      const started = processStarted(process.pid)
      // Leases are advisory; an unwritable registry folder must not block launch. Without a main model
      // no model runs, so no slot is claimed.
      const leases = onboarding ? { warnings: [], release: async () => {} } : await startupStep("launcher", "slot leases", () => claimSlots(registry, workspace, { start: started })).catch(() => ({ warnings: [], release: async () => {} }))
      // A project's own .nurel/workflow.json, which --workspace once switched to, is no longer read.
      const own = path.join(workspace, ".nurel", "workflow.json")
      const unread = await realpath(own).then(async (found) => found !== await realpath(filename).catch(() => filename), () => false)
        ? [{ group: "project", text: `${own} is no longer read: every project shares ${filename} and keeps its own model choices there.`, fix: "Choose this project's models again with /models or nurelcode model select, then remove that file." }] : []
      // What the launch tells the user, by group (src/launch-choice.js launchNotes): a line each here,
      // and in the terminal UI a short toast and Launch notes (/notes).
      const { launchNotes, noteLine } = await import("./launch-choice.js")
      const backedUp = unusable.error ? [{ group: "session", text: `NurelCode's settings in ${filename} cannot be used: ${unusable.error.problem}. ${unusable.error.backup
        ? `This session runs on its newest backup that works, ${path.basename(unusable.error.backup)}, read only: a change made here is not saved.` : "No backup of it works, so this session starts without them."}`,
      fix: unusable.error.backup ? "nurelcode registry restore puts that backup back, keeping this file beside it; or fix it in an editor and start again." : "Fix it in an editor, or move it away and start nurelcode again to set it up anew." }] : []
      const conflicts = [...(movedProject?.notes ?? []), ...(movedProject?.store ? await import("./team-relocation.js").then((module) => module.takeMoveNote(movedProject.store).catch((error) => [module.moveProblem(error)])) : []),
        ...launchNotes("session", [allowAll && ALLOW_ALL_NOTICE, skipping && SKIP_NOTICE], "context"), ...backedUp, ...unread,
        // Once on a home, the launch after one whose tidying found sessions to delete (src/sessions.js tidyNotice).
        ...onboarding ? [] : await import("./sessions.js").then((module) => module.tidyNotice(process.env)).catch(() => []), ...launchNotes("project", onboarding ? [] : (await projectChoices(filename, workspace).catch(() => ({ problems: [] }))).problems),
        ...launchNotes("models", slotConflicts(registry)), ...onboarding ? [] : [await sessionPrefixWarning(registry, workspace).catch(() => undefined)].filter(Boolean).map((note) => ({ group: "models", ...note })), ...unavailable, ...onboarding ? [] : keyNotes(registry), ...launchNotes("models", [...councilWarnings(registry), ...leases.warnings, ...tuning.problems, ...suggested]),
        // Over SSH without tmux or screen, a dropped connection ends the session and the coder turns it runs.
        ...(process.env.SSH_CONNECTION && !process.env.TMUX && !process.env.STY && !hosting ? [{ group: "session", text: "Running over SSH: a dropped connection ends this session, and coders it was running are marked interrupted on the next start, ready to resume.",
          fix: "From a Mac, nurelcode remote HOST keeps it running without tmux; or run nurelcode inside tmux or screen." }] : []),
        ...(registry.compaction?.auto === false ? [{ group: "session", text: "Automatic compaction is off: a session that fills its context stops on a cut-off reply until you run /compact.", fix: "Turn it on with nurelcode compaction set --auto on." }] : [])]
      for (const note of conflicts) process.stderr.write(`${noteLine(note)}\n`)
      const warnings = [...launchNotes("session", [failedUpgrade, runtime, database, runtimeData]), ...conflicts]
      // The UI asks to start again by creating this file before it exits: on the model server it added
      // to a launch without a main model, or on the session the file names, to run the agents saved since.
      const relaunch = path.join(tmpdir(), `nurelcode-relaunch-${process.pid}-${randomUUID()}`)
      // Where the runtime and its terminal UI take up agent changes while it runs (src/live-config.js).
      // A host's own folders live beside its record, not in the system's temporary folder, which macOS
      // empties of what sat there three days: a host runs for days, and its UIs attach whenever.
      const scratch = hosting ? path.dirname(hosting) : tmpdir()
      // Named with this launcher's pid, as its other temporary files are: once it is gone, a later
      // launch removes what it left (src/runtime-leftovers.js sweepLaunchLeftovers).
      const live = await mkdtemp(path.join(scratch, `nurelcode-live-${process.pid}-`))
      // An inherited presence folder belongs to another launch: a launch without a terminal UI clears it.
      const teamExit = terminalUi ? await startupStep("launcher", "team exit", async () => {
        const { prepareTeamExit } = await import("./team-exit.js")
        return prepareTeamExit(live)
      }) : { NUREL_WORKFLOW_TEAM_PRESENCE: undefined }
      // Unwritable state storage never blocks a launch: the runtime's errors then reach the terminal.
      const runtimeLog = await openRuntimeLog(process.env, new Date(), scope.key).catch(() => undefined)
      // The runtime keeps what it remembers and reads its global settings in folders of NurelCode's own
      // (ownFolders below), readied before the TUI config looks for the launch's theme there. Optional:
      // the runtime makes its folders itself, and installs its plugin API there when none is linked.
      await startupStep("launcher", "runtime folders", async () => {
        const { prepareRuntimeFolders } = await import("./runtime-folders.js")
        const modules = await pluginModules([path.resolve(path.dirname(selected), "..")]) ?? await pluginModules()
        await prepareRuntimeFolders(process.env, modules)
      }).catch(() => {})
      // A host's UIs restart through the attach that started each (src/host.js), not through this launch,
      // which also gives each its own ownership: a host launch runs no terminal UI of its own. The UI
      // starts in the look the loading screen showed, or without one the theme chosen, its font left to the UI.
      const tui = await startupStep("launcher", "tui config", async () => prepareTui(registry, process.env, !parsed.values["no-status"], filename, warnings, {
        connection: connection?.file, relaunch: hosting ? undefined : relaunch, allowAll: allowAll || skipping, folder: scratch, move: movedProject?.move,
        look: screen?.look ?? await import("./launch-screen.js").then((module) => module.currentLook({ workspace, sessionID: launchSession, measure: false })).catch(() => undefined),
        runtimeOwnership: hosting ? undefined : cli.tuiOwnership(passthrough) }))
      if (tui.warning) process.stderr.write(`${tui.warning}\n`)
      const user = runtimeSettings(process.env)
      const { gitPathFolder } = await import("./git-binary.js")
      // Optional: without the folder the runtime keeps the git on PATH.
      const gitFolder = await startupStep("launcher", "git folder", () => gitPathFolder(path.join(nurelFolders().config, "bin"), {
        directory: workspace, searchPath: process.env.PATH,
      })).catch(() => undefined)
      // Plugins note here a turn they refused whose reason the runtime hides; shown once it exits.
      const failures = path.join(tmpdir(), `nurelcode-refusals-${process.pid}-${randomUUID()}.jsonl`)
      // ps, top and Activity Monitor name the session's process nurelcode, not the runtime's binary.
      const named = await namedRuntime(selected).catch(() => selected)
      for (const line of await cleared) startupMark("launcher", line)
      // Bun unpacks the runtime's native libraries into its own folder; those of earlier runtimes go
      // beside this one's start (its own are too new to be taken).
      const runtimeTemp = await temporary
      if (runtimeTemp) void leftovers.then((module) => module.sweepRuntimeTemp(runtimeTemp)).then((swept) => {
        if (swept.removed) startupMark("launcher", `removed ${swept.removed} native librar${swept.removed === 1 ? "y" : "ies"} earlier runtimes unpacked (${Math.round(swept.bytes / 1048576)} MB)`)
      }).catch(() => {})
      // The launchers the runtime ends with: those of a launch /restart started again, and this one.
      const launchers = [process.env[RELAUNCH_VARIABLE], await started.then((at) => at === undefined ? undefined : `${process.pid}:${at}`)].filter(Boolean).join(" ")
      // The runtime appends its plugins' and terminal UI's marks to the launch's timeline.
      const startup = releaseStartup()
      // The runtime starts on the loading screen and paints over it.
      screen?.handOver()
      // A headless run's process exits at the runtime's first idle: the cut-off plugin notes there how
      // each of main's replies ended, so a cut-off turn is continued below (src/headless-run.js).
      const { checkRunCompletion, continueRun, limitRun, openRecord, runArgs, runRecord } = headless ? await import("./headless-run.js") : {}
      const outcome = headless ? path.join(tmpdir(), `nurelcode-run-${process.pid}-${randomUUID()}.jsonl`) : undefined
      const recording = headless && parsed.values.record !== undefined ? await openRecord(path.resolve(parsed.values.record[0]), passthrough, workspace) : undefined
      // The settings a host's attached terminal UIs start with too (src/host.js publishHost).
      const settings = {
        // A project's own runtime config (opencode.json, .opencode/) loads its plugins and MCP servers
        // at launch, before any prompt: a cloned repository's would run code. Off unless the user
        // chose; its AGENTS.md still reaches the prompt (projectInstructions in src/config.js).
        projectConfig: parsed.values["project-config"] ? true : user.projectConfig === undefined ? false : undefined,
        // The runtime lists every Claude Code and ~/.agents skill in both the system prompt and
        // the skill tool (about 28k tokens on the development workstation, minutes of prefill
        // on a local model) for instructions written for another harness. The user can opt in.
        externalSkills: user.externalSkills === undefined ? false : undefined,
      }
      // What a terminal UI of this session reads from its environment, whether this launch starts it or attaches it to the host.
      // The runtime reads the team's exit presence too (src/team-exit.js announceTeamRoot).
      const uiEnv = { ...tui.env, ...teamExit, NUREL_WORKSPACE: workspace, NUREL_PROJECT_SCOPE: scope.id, [LIVE_VARIABLE]: live, ...(runtimeLog ? { [RUNTIME_LOG_VARIABLE]: runtimeLog.file } : {}),
        ...(process.env[REGISTRY_BACKUP_VARIABLE] ? { [REGISTRY_BACKUP_VARIABLE]: process.env[REGISTRY_BACKUP_VARIABLE] } : {}) }
      // A host serves on a free loopback port behind a password of its own, never on a network address.
      const served = hosting ? await hostServer() : undefined
      // ANCHORS_VARIABLE: this runtime keeps the locks it holds visible (src/lock.js possibleOwners).
      const env = runtimeEnv({ PYTHONUNBUFFERED: "1", ...privateEnvironment(), ...uiEnv, [ANCHORS_VARIABLE]: "1", ...served?.env,
        ...(gitFolder ? { PATH: [gitFolder, process.env.PATH].filter(Boolean).join(path.delimiter) } : {}), ...(runtimeTemp ? { BUN_TMPDIR: runtimeTemp } : {}),
        ...(outcome ? { [RUN_OUTCOME_VARIABLE]: outcome } : {}) }, {
        cwd: workspace, config, tuiConfig: tui.tuiConfig, ...settings,
        failures, startup, launchers: launchers || undefined,
        // The terminal UI draws at once instead of waiting for the runtime's first answers.
        fastBoot: true,
        // Never the model picks, settings, agents or permissions another runtime left in the shared folders.
        ownFolders: true,
      })
      const promptState = !hosting && !headless
        ? await import("./runtime-folders.js").then((module) => module.attachedState(process.env, {}, live, workspace)) : undefined
      if (promptState) Object.assign(env, { XDG_STATE_HOME: promptState.home })
      // Its error output goes to the log (src/runtime-log.js): written over the UI it wrecks the screen.
      // A recorded run's output also goes to its transcript.
      const startRuntime = (argv, input) => {
        const spawned = spawn(named, argv, { cwd: workspace, env, stdio: [input, recording ? "pipe" : "inherit", runtimeLog?.handle.fd ?? "inherit"] })
        spawned.stdout?.on("data", (chunk) => { process.stdout.write(chunk); recording.transcript.write(chunk) })
        return spawned
      }
      // A headless run's transcript carries the model's reasoning, unless the user opts out.
      const runArguments = headless ? runArgs(passthrough, CAPABILITIES.runThinking) : passthrough
      // The runtime starts under its install lock, once nothing replaced it while this launch prepared,
      // and under the home's database lock, once the database is safe for its version (guardDatabase).
      // One replaced meanwhile gets a launch prepared for it instead, and one refused starts nothing:
      // what this one made goes.
      const giveBack = () => Promise.all([tui.cleanup(), rm(live, { recursive: true, force: true }), leases.release(), ...runtimeLog ? [closeRuntimeLog(runtimeLog)] : []]).catch(() => {})
      const admitted = await startupStep("launcher", "runtime admitted", () => admit()).catch(async (error) => {
        await giveBack()
        throw error
      })
      if (!admitted) {
        await giveBack()
        return
      }
      // Project clear holds the same database lock. Recheck the identity after
      // admission, including time spent waiting for a concurrent clear.
      try {
        if ((await projectScope(workspace)).id !== scope.id) throw new Error("Project identity changed during startup. Reopen NurelCode.")
        if (movedProject?.relocate) {
          const recoveryEnv = runtimeEnv({ ...privateEnvironment() }, { cwd: workspace, config: {}, ownFolders: true, projectConfig: false })
          await import("./team-relocation.js").then((module) => module.relocateBeforeLaunch(movedProject, named, recoveryEnv)).catch((error) => {
            throw new Error(`Could not resume the renamed project (${error.message}). Start a new main session to recover saved work.`, { cause: error })
          })
        }
      } catch (error) {
        admitted()
        await giveBack()
        throw error
      }
      const child = served ? startRuntime(served.argv, "ignore") : startRuntime(cli.tui({ session: forwardedSession.session || forwardedSession.resume ? undefined : movedProject?.sessionID ?? parsed.values.session, resume: parsed.values.continue && !movedProject?.sessionID, passthrough: runArguments }), "inherit")
      // The record an attach reads: where the host serves, the password, how its terminal UIs start,
      // and the NurelCode build it runs, which an attach must match (src/host.js attachHost).
      if (served) child.once("spawn", () => void Promise.all([started, import("./update.js").then((module) => module.nurelcodeBuild())]).then(([at, nurelcode]) => publishHost(hosting, { workspace, pid: process.pid, started: at, port: served.port, url: served.url,
        password: served.password, runtime: named, version: actualVersion, nurelcode, tuiConfig: tui.tuiConfig, env: uiEnv, settings }))
        .catch((error) => process.stderr.write(`NurelCode could not publish its host record ${hosting}: ${error.message}\n`)))
      const spawning = new Promise((resolve) => { child.once("spawn", resolve); child.once("error", resolve) })
      child.once("spawn", () => startupMark("launcher", "spawn", { runtime: actualVersion, child: child.pid }))
      const unforward = forwardSignals(child)
      // A host whose record or project folder is gone ends as host stop ends it.
      const unwatch = served ? watchHostRecord(hosting, workspace, (why) => {
        process.stderr.write(`NurelCode's host ends: ${why}.\n`)
        process.kill(process.pid, "SIGTERM")
      }) : () => {}
      if (headless) limitRun(child, limits.until)
      child.once("error", (error) => {
        screen?.release()
        process.stderr.write(`Cannot start NurelCode runtime: ${error.message}\n`)
        process.exitCode = 1
      })
      // The checks end with the session; a check still waiting must not keep this process alive.
      // A few program starts are timed beside them, for the warning and the team's gate watch. Then
      // the record follows the registry and the servers until the session ends.
      if (connection) void connector.connectAgents({ registry, record: connection.record, publish: connection.publish, filename, discovered,
        executable: selected, probe: parsed.values.probe, signal: connection.stop.signal,
        starts: true }).then(async () => {
        startupMark("launcher", "models checked")
        // The checks read each gateway's connect document again: a role-backed plugin it gained or
        // lost since this launch's configuration applies at the runtime's next reload, asked for as
        // /plugins asks for one (the runtime reloads once nothing runs). A video model a gateway lists
        // only in its video capabilities is read now too.
        if (!onboarding) await import("./plugins/connect.js").then((module) => module.refreshGatewayMedia(registry, { signal: connection.stop.signal })).catch(() => {})
        const now = onboarding ? ready : await import("./plugins/catalog.js").then((module) => module.readyPlugins({ registry: filename, workspace, cached: true }), () => ready)
        if (String(now) === String(ready)) return
        startupMark("launcher", `plugins ready now: ${now.join(", ") || "none"}`)
        await requestReload(live)
      }).then(() => connector.watchConnections({ registry, record: connection.record, publish: connection.publish, filename, workspace, signal: connection.stop.signal }))
        .catch(() => {})
      // Worktrees nothing needs (ended tasks', warm ones of agents no longer coding) are retired in the
      // background once the UI is up (src/team-cleanup.js retireWorktrees): the runtime walks every git
      // worktree of the project at each start. A project without a team has none. Then the records of
      // tasks whose cleanup ended team.sessionDays ago leave the folders every merge sweep lists, and
      // the pins of their candidates go (src/team-record-archive.js).
      if (connection && !onboarding) setTimeout(() => void import("./team-store.js").then((module) => module.teamStore(workspace, { initialize: false })).then(async (store) => {
        const { retireWorktrees } = await import("./team-cleanup.js")
        const { archiveEndedTasks } = await import("./team-record-archive.js")
        await retireWorktrees(store, { coders: Object.entries(registry.specialists).filter(([, item]) => item.enabled && agentRole(item) === "coder").map(([id]) => id) })
        await archiveEndedTasks(store, { days: registry.team?.sessionDays ?? TEAM_DEFAULTS.sessionDays })
      }).catch(() => {}), 20000).unref()
      // Every tuning trigger, rough results included, from the team's record and the timing log, in the
      // background once the UI is up (src/tune-triggers.js): main hears of a new suggestion in a note
      // and the user sees it as a notice (src/model-sync-plugin.js).
      if (connection && !onboarding) setTimeout(() => void import("./tune-triggers.js").then((module) => module.evaluateTriggers({ registryFile: filename, registry, workspace })).catch(() => {}), 30000).unref()
      // The image library's scratch images past its cap (src/image-library.js pruneImages), in the
      // background once the UI is up, with the team's unfinished tasks, whose images stay.
      if (!onboarding) setTimeout(() => void (async () => {
        const { imageSettings, pruneImages } = await import("./image-library.js")
        const team = await stat(path.join(workspace, ".nurel", "team", "manifest.json")).then(() => true, () => false)
        const activeTasks = !team ? new Set() : await import("./team-store.js").then((module) => module.teamStore(workspace, { initialize: false }))
          .then((store) => store.tasks({ activeOnly: true })).then((tasks) => new Set(tasks.map((task) => task.id)), () => undefined)
        await pruneImages(workspace, { capBytes: imageSettings(registry).capBytes, activeTasks })
      })().catch(() => {}), 25000).unref()
      // The signal handlers stay through the cleanup (a Ctrl-C then cannot kill this launcher halfway,
      // leaving its agents' services running), and a cleanup that hangs ends the launcher after 30 s,
      // unless it started the launch again, whose runtime ends with this launcher. Not sooner: on a
      // loaded Mac (load average 250) finding and stopping one service that ignores SIGTERM took 28 s.
      const cleaning = { relaunched: false }
      const cleanup = () => {
        unwatch()
        connection?.stop.abort()
        const bound = setTimeout(() => { if (!cleaning.relaunched) process.exit() }, 30000)
        void Promise.allSettled([
          hosting && unpublishHost(hosting),
          refusals(failures).then((messages) => { for (const message of messages) process.stderr.write(`${message}\n`) }).finally(() => rm(failures, { force: true })),
          tui.cleanup().catch((error) => process.stderr.write(`Cannot clean UI config: ${error.message}\n`)),
          promptState ? promptState.settle().finally(() => rm(live, { recursive: true, force: true })) : rm(live, { recursive: true, force: true }),
          leases.release(),
          connection?.publish.close(),
          // Started again as the user started it, on the session the UI named; its exit is this launch's.
          // Otherwise the user quit: what this session's agents left running stops, and one line says
          // so (src/team-services.js). A headless run leaves that to the next launch's start.
          readFile(relaunch, "utf8").then((named) => rm(relaunch).then(() => {
            cleaning.relaunched = true
            const again = spawn(process.execPath, [process.argv[1], ...relaunchArgs(process.argv.slice(2), named.trim())], { stdio: "inherit", env: { ...process.env, [RELAUNCH_VARIABLE]: launchers } })
            const unforwardAgain = forwardSignals(again)
            again.once("error", (error) => { process.stderr.write(`Cannot start NurelCode again: ${error.message}\n`); process.exitCode = 1 })
            again.once("exit", (code, signal) => {
              unforwardAgain()
              process.exitCode = exitCode(code, signal)
            })
          }), async (error) => {
            if (error.code !== "ENOENT" || headless) return
            const { stopSessionLeftovers } = await import("./team-services.js")
            const line = await stopSessionLeftovers(workspace, launchers)
            // The terminal may be gone (closed, a dropped SSH connection): a failed write is ignored.
            if (line) write(2, `${line}\n`, () => {})
          }),
        ]).then(() => {
          clearTimeout(bound)
          unforward()
        })
      }
      const finish = (code, signal) => {
        // The terminal may be gone already (a dropped SSH connection): a failed write is ignored.
        if (process.stdout.isTTY) write(1, terminalRestore(code, signal), () => {})
        if (runtimeLog) void closeRuntimeLog(runtimeLog).then((text) => { if (text) process.stderr.write(text) }).catch(() => {})
        process.exitCode = exitCode(code, signal)
      }
      if (!headless) {
        child.once("close", cleanup)
        child.once("exit", finish)
      }
      // The run's turn, continued once in a run of its own when the run would end on a cut-off reply.
      if (headless) child.once("close", (code, signal) => {
        unforward()
        void continueRun({ code, signal, ...child.limited ? { limited: true } : {} }, { runtime: startRuntime, outcome, args: runArguments, limits }).catch((error) => {
          process.stderr.write(`NurelCode could not continue the run: ${error.message}\n`)
          return { code, signal, replies: [], continued: false }
        }).then(async (result) => {
          const ended = await checkRunCompletion(result, workspace, limits).catch((error) => {
            process.stderr.write(`NurelCode could not check unfinished team tasks: ${error.message}\n`)
            return result
          })
          // A record that cannot be written never changes how the run ends.
          if (recording) await readFile(new URL("../package.json", import.meta.url), "utf8").then((manifest) => recording.save(runRecord({ registry, args: runArguments,
            versions: { nurelcode: JSON.parse(manifest).version, runtime: actualVersion ?? null },
            checks: evidence.checks, limits: evidence.limits, replies: ended.replies, continued: ended.continued, exitCode: exitCode(ended.code, ended.signal) })))
            .catch((error) => process.stderr.write(`NurelCode could not save the run record in ${parsed.values.record[0]}: ${error.message}\n`))
          rm(outcome, { force: true }).catch(() => {})
          finish(ended.code, ended.signal)
          cleanup()
        })
      })
      await spawning
      // The database lock is let go once this runtime has the database open.
      admitted(child)
    }
    screen?.status("starting the runtime…")
    // The runtime's upgrade and a wait for another launch's say so on the loading screen, and in the shell.
    return command === "run" ? withRuntimeLaunch(executable, versionCache, launch, { data: process.env, log: (line) => screen ? screen.note(line) : process.stderr.write(`${line}\n`) }) : launch()
  }
  throw new Error(`Unknown command: ${command}. Run nurelcode help for available commands.`)
}

// argv can contain a symlink while the module URL uses its real path. A
// skipped invocation exits zero even when the requested check would fail.
if (import.meta.main ?? (process.argv[1] && await realpath(process.argv[1]).catch(() => undefined) === fileURLToPath(import.meta.url))) {
  const { endOnUnhandled } = await import("./unhandled.js")
  endOnUnhandled()
  main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = error.exitCode ?? 1 })
}

// A launch's arguments again, opening the session the UI names: --continue would open the latest
// one instead, and of two --session options the last wins. The runtime itself refuses a second
// session, so one passed through after -- goes. Anything but a session ID (the empty file of a
// launch that added its main model) starts it as it was started.
export function relaunchArgs(args, session) {
  if (!/^ses_\w+$/.test(session ?? "")) return args
  const end = args.includes("--") ? args.indexOf("--") : args.length
  const passed = args.slice(end)
  return [...args.slice(0, end).filter((arg) => !["-c", "--continue"].includes(arg)), "--session", session,
    ...passed.filter((arg, index) => !["-c", "--continue", "-s", "--session"].includes(arg) && !["-s", "--session"].includes(passed[index - 1]) && !/^(-s|--session)=/.test(arg))]
}

// Read path options once each. Never swallow an option as a path or scan the
// arguments after --. For SSH and companion commands only the leading paths belong here.
function pathOptions(args, leading = false) {
  const found = { rest: [], registry: undefined, workspace: undefined }
  for (let index = 0; index < args.length; index++) {
    const name = /^--(registry|workspace)(=|$)/.exec(args[index])?.[1]
    if (args[index] === "--" || leading && !name) return { ...found, rest: [...found.rest, ...args.slice(index)] }
    if (!name) {
      found.rest.push(args[index])
      continue
    }
    if (found[name] !== undefined) throw new Error(`Specify --${name} only once.`)
    const value = args[index].includes("=") ? args[index].slice(args[index].indexOf("=") + 1) : args[++index]
    if (!value?.trim() || value.startsWith("-")) throw new Error(`--${name} requires a path. Use ./ for names starting with a dash.`)
    found[name] = value
  }
  return found
}

// CLI actions recorded as the user or changing the limits on autonomous work.
// Keep status, evidence collection and agent tools available during a run.
function userDecision(command, target, action) {
  if (command === "desktop") return Boolean(target && target !== "show")
  if (command === "testing") return ["trust", "init"].includes(target) || target === "baseline" && Boolean(action)
  if (command === "production") return ["approve", "deny", "grant", "revoke", "approval"].includes(target)
  if (command === "team") return ["pause", "resume", "set", "accept", "reject"].includes(target)
  if (command === "lessons") return ["accept", "reject", "undo", "remove"].includes(target)
  if (command !== "goal") return false
  if (target === "relentless") return Boolean(action) && action !== "status"
  return ["reuse", "swarm", "accept", "reject", "confirm", "undo"].includes(target)
}

// Everything a context read depends on; a difference means the stored result is stale.
function readIdentity(registry, providerID, alias) {
  const provider = registry.providers[providerID]
  const model = provider?.models[alias]
  return JSON.stringify(model && [provider.baseURL, provider.kind, provider.contextSource, provider.apiKeyEnv, model.id, model.slot, model.contextMode, model.outputMode, model.context, model.serverOutput])
}

// --since accepts a duration back from now (30m, 2h, 3d) or a local date.
function sinceDate(value) {
  if (value === undefined) return undefined
  const ago = value.match(/^(\d+)([mhd])$/)
  if (ago) return new Date(Date.now() - Number(ago[1]) * { m: 60000, h: 3600000, d: 86400000 }[ago[2]])
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return new Date(`${value}T00:00:00`)
  throw new Error("--since takes a duration like 30m, 2h or 3d, or a date YYYY-MM-DD")
}

// What a catalogue refresh (src/catalog.js refreshCatalog) did, a line each.
function refreshLines(result) {
  const lines = [...result.updated.map((item) => `${item.model} (${item.id}): ${item.changes.join(", ")}`),
    ...result.kept.map((item) => `${item.model} (${item.id}): kept ${item.kept.join(", ")}, set by hand; catalog openrouter refresh --reset takes the catalogue's`), ...result.warnings]
  return lines.length ? lines : ["Every OpenRouter model matches the catalogue."]
}
