import { access, chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { Server } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { buildConfig, promptTools } from "./config.js"
import { privateEnvironment } from "./privacy.js"
import { CAPABILITIES, EVENTS, EXPECTATIONS, GENERATIONS, PROJECT_CONFIG_FILE, RUNTIME, STORE_COLUMNS, banner, cli, missingColumns, runtimeDatabase, filesObservation, phaseTimeouts, pluginModules, providerTimeouts, runOutcome, runtimeEnv, runtimePackages, runtimeProfile, runtimeTools, sdkClient, serverPassword, strippedHeaders, storedMessageShapes, transcript, SKILL_TOOL, deleteSession, serverAuthorization, storedSession, OVERFLOW_FAILURE } from "./engine/index.js"
import { readChanges, readDiff } from "./files-git.js"
import { brandBinary } from "./runtime-brand.js"
import { gitBinary } from "./git-binary.js"
import { ancestors, seedRuntimePlugins, withRuntimeFixture } from "./runtime-sandbox.js"
import { REPLACED_TUI_PLUGINS } from "./tui-config.js"
import { TUI_EXPECTATIONS, TUI_PROFILES } from "./engine/ui.js"
import { UPDATE_COMMAND } from "./ui/update-model.js"
import { escapeRegExp } from "./escape-regexp.js"

// `nurelcode runtime verify`: checks a candidate runtime against the adapter's contract
// (EXPECTATIONS and CAPABILITIES in src/engine/index.js) before a runtime upgrade, without
// inference or network. Every runtime process runs in a private sandbox (HOME and XDG folders of
// its own, PWD = its working directory) against a scripted provider inside the probe plugin
// (src/runtime-probe/probe-plugin.js). Spec §6:
// docs/superpowers/specs/2026-10-16-runtime-adapter-and-conformance.md.

// The TUI checks (spec §6, slice 8): one session of the candidate's TUI in a terminal with the TUI
// probe as its only plugin, driven by tui-terminal.py, and what the probe recorded.
const TUI_CHECKS = [
  { id: "C14", group: "tui", slice: 8, name: "TUI API members" },
  { id: "C15", group: "tui", slice: 8, name: "Slots" },
  { id: "C16", group: "tui", slice: 2, name: "Commands and keys" },
  { id: "C17", group: "tui", slice: 8, name: "Dialog sizes" },
  { id: "C18", group: "tui", slice: 2, name: "Overlay keys" },
  { id: "C20", group: "tui", slice: 8, name: "Stored values, theme and route" },
  { id: "C23", group: "tui", slice: 8, name: "Server and UI channel" },
]
// Each check, the group --only selects it by, and the adapter slice a failure belongs to. Every
// check measures the candidate against the capability profile its version selects (useRuntime).
export const CHECKS = [
  { id: "C0", group: "server", slice: 1, name: "Capability profile" },
  { id: "C1", group: "cli", slice: 1, name: "Version and CLI surface" },
  { id: "C2", group: "cli", slice: 1, name: "Environment" },
  { id: "C3", group: "server", slice: 5, name: "Config schema" },
  { id: "C4", group: "server", slice: 1, name: "Directory resolution" },
  { id: "C5", group: "server", slice: 3, name: "Plugin load, tool and hook payloads" },
  { id: "C6", group: "server", slice: 5, name: "Fetch chain and session headers" },
  { id: "C6t", group: "server", slice: 5, name: "Provider timeouts" },
  { id: "C27", group: "server", slice: 5, name: "Provider retries and the wait between chunks" },
  { id: "C7", group: "server", slice: 3, name: "Tool metadata and part writes" },
  { id: "C8", group: "server", slice: 3, name: "Child session" },
  { id: "C9", group: "server", slice: 3, name: "Events and disposal" },
  { id: "C10", group: "server", slice: 7, name: "Automatic compaction" },
  { id: "C11", group: "server", slice: 7, name: "Failure kinds" },
  { id: "C12", group: "server", slice: 1, name: "Run outcome and refused turns" },
  { id: "C13", group: "server", slice: 7, name: "Stored message shapes" },
  { id: "C21", group: "server", slice: 1, name: "Process topology" },
  { id: "C22", group: "server", slice: 6, name: "Session API" },
  { id: "C25", group: "server", slice: 6, name: "Files and Changes API" },
  // The columns host list, the session picker and nurelcode sessions read straight from the database.
  { id: "C26", group: "server", slice: 6, name: "Session store columns" },
  // What NurelCode's plugins set and read of a turn, measured on the probe's (EXPECTATIONS.shapes).
  { id: "C28", group: "server", slice: 3, name: "Turn parameters, events and routes plugins rely on" },
  // The runtime's words NurelCode matches with nothing cheaper to measure them by (EXPECTATIONS.words).
  { id: "C29", group: "server", slice: 1, name: "Runtime words NurelCode matches" },
  // What nurelcode sessions prune and a launch's tidying delete sessions through.
  { id: "C30", group: "server", slice: 6, name: "Session deletion" },
  { id: "C19", group: "tui", slice: 1, name: "Exit epilogue" },
  // The TUI probe (src/runtime-probe/tui-probe.jsx) in a terminal: what the TUI adapter relies on.
  ...TUI_CHECKS,
  // NurelCode's own configuration and plugins in the candidate: main's request offers what its prompt names.
  { id: "C24", group: "prompt", slice: 3, name: "Main's prompt names only offered tools" },
]
const DEFAULT_GROUPS = ["cli", "server", "tui", "prompt"]
// Focused diagnosis selectors, each for one server check that also runs with every server check:
// beta.92's failures (C11), files (C25), the reply path's retries (C27), the turn shapes plugins rely on (C28) and session deletion (C30).
const FOCUSED = { failures: "C11", files: "C25", retries: "C27", shapes: "C28", deletion: "C30" }
const GROUPS = [...DEFAULT_GROUPS, ...Object.keys(FOCUSED)]
const PROBE = fileURLToPath(new URL("./runtime-probe/probe-plugin.js", import.meta.url))
const PRIVACY = fileURLToPath(new URL("./privacy-plugin.js", import.meta.url))
const STAMPS = ["a", "b", "c"]
// What the probe run asks; the TUI shows it as the session's first message.
const PROBE_MESSAGE = "Run the NurelCode runtime probe."
// The scripted provider's final answer in the probe's child session (src/runtime-probe/probe-plugin.js).
const CHILD_ANSWER = "Probe child finished"

/**
 * Runs every check of the selected groups against the runtime binary `candidate` and returns the
 * report: { candidate, version, profile, pinned, checks: [{ id, name, slice, ok, detail }], workspace, reworded },
 * where profile is runtimeProfile(version), the behaviour the checks expect of the candidate.
 * The plugin API comes from `modules` (a node_modules folder), else from beside the binary.
 * With `branded` (by default when no `only` narrows the run) the same checks run again against a copy
 * reworded as an install rewords it (src/runtime-brand.js), rows marked "r"; reworded says how it went.
 * @param {{ candidate: string, modules?: string, only?: string[], keep?: boolean, branded?: boolean }} options
 */
export async function verifyRuntime(options) {
  const only = options.only ?? DEFAULT_GROUPS
  const unknown = only.filter((group) => !GROUPS.includes(group))
  if (unknown.length) throw new Error(`Unknown check groups: ${unknown.join(", ")}; use ${GROUPS.join(", ")}`)
  const candidate = await runtimeBinary(options.candidate)
  const selected = CHECKS.filter((check) => only.includes(check.group) || only.some((group) => FOCUSED[group] === check.id))
  const results = new Map()
  const report = { candidate, version: undefined, profile: undefined, pinned: RUNTIME.version, checks: [], workspace: undefined }
  const failure = new Error("Runtime verification checks failed")
  // A candidate is measured as it runs, its own requests too: the network guard is for tests.
  await withRuntimeFixture({ name: "runtime-verify", timeout: 540000, runtime: candidate, version: null, keep: options.keep, internet: true,
    topology: selected.some((check) => check.id === "C21") }, async ({ directory, run, topology }) => {
    report.workspace = options.keep ? directory : undefined
    const sandbox = await prepareSandbox(directory)
    sandbox.topology = Boolean(topology)
    const base = sandbox.env
    // The fixture has already selected the profile of the version the candidate printed. The
    // version alone, as 2 prints it with the runtime's name ("opencode v2.1.3"); as printed when unreadable.
    const printed = (await run(candidate, cli.version(), { env: base }, { name: "version", timeout: 15000 })).stdout.trim()
    report.profile = runtimeProfile(printed)
    report.version = report.profile.version ?? printed
    const plugins = await findPluginModules(candidate, options.modules, report.version)
    await seedRuntimePlugins(directory, [plugins.directory], plugins.version)
    // A check that cannot run fails with its reason; the others still run.
    const check = async (id, measure) => {
      if (!selected.some((item) => item.id === id)) return
      results.set(id, await Promise.resolve().then(measure).catch((error) => ({ ok: false, detail: String(error?.message ?? error).split("\n")[0] })))
    }
    const spawn = (args, name, extra = {}) => run(candidate, args, { cwd: sandbox.project, env: runtimeEnv(base, { cwd: sandbox.project, ...extra.env }) },
      { name, timeout: extra.timeout ?? 60000, anyExit: true, stdout: extra.stdout ?? "pipe" })
    await check("C1", () => cliSurface(spawn, report.version))
    const probed = selected.some((item) => ["C0", "C4", "C5", "C6", "C7", "C8", "C9", "C10", "C11", "C13", "C22", "C19", "C26", "C28"].includes(item.id))
      ? await probeRun(spawn, sandbox, { compaction: selected.some((item) => ["C10", "C13"].includes(item.id)), failures: selected.some((item) => item.id === "C11"), sessions: selected.some((item) => item.id === "C22"), stored: selected.some((item) => item.id === "C13"),
        shapes: selected.some((item) => item.id === "C28") }).catch((error) => ({ error })) : undefined
    await check("C0", async () => probed.error ? { ok: false, detail: `The probe run failed: ${probed.error.message.split("\n")[0]}` } : capabilityProfile(probed, report))
    for (const [id, measure] of [["C4", directoryResolution], ["C5", hookPayloads], ["C6", fetchChain], ["C7", toolMetadata], ["C8", childSession], ["C9", eventsAndDisposal]])
      await check(id, async () => probed.error ? { ok: false, detail: `The probe run failed: ${probed.error.message.split("\n")[0]}` } : measure(probed, sandbox))
    await check("C6t", () => providerTimeoutBounds(spawn, sandbox))
    await check("C27", () => retryContract(spawn, sandbox))
    await check("C10", () => probed.error ? { ok: false, detail: `The probe run failed: ${probed.error.message.split("\n")[0]}` } : compactionContract(probed, sandbox))
    await check("C11", () => probed.error ? { ok: false, detail: `The probe run failed: ${probed.error.message.split("\n")[0]}` } : failureKinds(probed))
    await check("C22", () => probed.error ? { ok: false, detail: `The probe run failed: ${probed.error.message.split("\n")[0]}` } : sessionAPI(probed, sandbox))
    await check("C12", () => refusedTurns(spawn, sandbox))
    await check("C13", () => probed.error ? { ok: false, detail: `The probe run failed: ${probed.error.message.split("\n")[0]}` } : storedShapes(probed, sandbox))
    await check("C25", () => filesAPI(run, candidate, base, sandbox, plugins, report.version))
    await check("C30", () => sessionDeletion(run, candidate, base, sandbox, plugins, report.version))
    await check("C26", async () => {
      if (probed.error) return { ok: false, detail: `The probe run failed: ${probed.error.message.split("\n")[0]}` }
      const missing = await missingColumns(runtimeDatabase(base).active)
      return missing.length ? { ok: false, detail: `The session database lacks ${missing.join(", ")}, which NurelCode reads (src/engine/v1/store.js STORE_COLUMNS)` }
        : { ok: true, detail: `${Object.entries(STORE_COLUMNS).map(([table, columns]) => `${table}: ${columns.join(", ")}`).join("; ")}` }
    })
    await check("C28", async () => probed.error ? { ok: false, detail: `The probe run failed: ${probed.error.message.split("\n")[0]}` } : turnShapes(probed))
    await check("C29", () => runtimeWords(candidate))
    await check("C24", () => mainPrompt(spawn, sandbox))
    await check("C19", async () => probed.error ? { ok: false, detail: "No session: the probe run failed" } : exitEpilogue(run, candidate, base, sandbox, probed))
    const tui = selected.some((item) => TUI_CHECKS.some((entry) => entry.id === item.id)) && !probed?.error ? await tuiProbe(run, candidate, base, sandbox, probed).catch((error) => ({ error })) : undefined
    for (const entry of TUI_CHECKS) await check(entry.id, async () => !probed || probed.error ? { ok: false, detail: "No session: the probe run failed" }
      : tui.error ? { ok: false, detail: `The TUI probe failed: ${tui.error.message.split("\n")[0]}` } : TUI_MEASURES[entry.id](tui))
    // Last: printing the configuration leaves the runtime's config-folder install lock behind
    // (1.4.3 exits before its background install releases it), and a later process would wait
    // for that lock to go stale.
    await check("C2", () => environment(candidate, spawn, sandbox))
    await check("C3", () => configSchema(spawn, sandbox))
    await check("C21", async () => {
      probed?.probe?.filter((entry) => entry.type === "init").forEach((entry) => topology.attest("server", entry.pid))
      tui?.trace?.filter((entry) => ["channel-server-ready", "channel-ui-ready"].includes(entry.type)).forEach((entry) => topology.attest(entry.type, entry.pid))
      const result = await topology.finish()
      if (!result.ok) report.workspace = directory
      return { ok: result.ok, detail: result.detail }
    })
    // Negative grades stay reports to the caller, but must fail the fixture so its child logs and
    // sandbox survive. A later assertion on the returned report is too late to preserve them.
    const failed = selected.filter((check) => !results.get(check.id)?.ok)
    if (!failed.length) return
    failure.message = failed.map((check) => `${check.id} ${results.get(check.id)?.detail ?? "the check did not report a result"}`).join("\n")
    throw failure
  }).catch((error) => {
    if (error !== failure) throw error
    report.workspace = error.workspace
    report.diagnostics = error.diagnostics
  })
  report.checks = selected.map((item) => ({ ...item, ...results.get(item.id) }))
  if (!(options.branded ?? !options.only)) return report
  // NurelCode runs the runtime reworded (src/runtime-brand.js), not as npm installed it: a copy is
  // reworded as an install would be, and the same checks run against it, each row marked "r".
  const plugins = await findPluginModules(candidate, options.modules, report.version).catch(() => undefined)
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-verify-reworded-"))
  const copy = path.join(folder, path.basename(candidate))
  await copyFile(candidate, copy)
  await chmod(copy, 0o755)
  const brand = await brandBinary(copy, path.join(folder, "brand.json"))
  const reworded = brand?.status === "branded" ? await verifyRuntime({ ...options, candidate: copy, modules: plugins?.directory ?? options.modules, branded: false }) : undefined
  if (!options.keep) await rm(folder, { recursive: true, force: true })
  report.reworded = { candidate: copy, status: brand?.status, changed: brand?.changed.length ?? 0, ...brand?.reason ? { reason: brand.reason } : {}, ...reworded?.workspace ? { workspace: reworded.workspace } : {} }
  report.checks.push(...reworded ? reworded.checks.map((check) => ({ ...check, id: `${check.id}r`, name: `${check.name} (reworded)` }))
    : [{ id: "R0", group: "brand", slice: 1, name: "Reworded runtime", ok: Boolean(brand), detail: brand ? `not reworded (${brand.reason ?? brand.status}): NurelCode runs it as installed, which the checks above cover` : "the candidate could not be read to reword it" }])
  return report
}

// The report as a table: one row per check, the failures with the adapter slice that owns them.
export function verifyTable(report) {
  const width = Math.max(...report.checks.map((check) => check.name.length))
  const rows = report.checks.map((check) => `  ${check.id.padEnd(4)} ${check.ok ? "pass" : "FAIL"}  ${check.name.padEnd(width)}  ${check.detail}${check.ok ? "" : ` (slice ${check.slice})`}`)
  const failed = report.checks.filter((check) => !check.ok).length
  const profile = report.profile ? `, checked as runtime ${report.profile.profile}${report.profile.known ? "" : " (no profile of its own)"}` : ""
  return [`Runtime ${report.version ?? "unknown"} at ${report.candidate}${profile} (NurelCode pins ${report.pinned})`, ...rows,
    `${report.checks.length - failed} passed, ${failed} failed${report.workspace ? `; sandbox ${report.workspace}` : ""}`,
    ...(report.diagnostics ? [`Diagnostics: ${report.diagnostics}`] : []), ""].join("\n")
}

async function prepareSandbox(directory) {
  const folder = (name) => path.join(directory, name)
  for (const name of ["home", "config", "data", "state", "cache", path.join("project", RUNTIME.projectFolder)]) await mkdir(folder(name), { recursive: true })
  return {
    directory, project: folder("project"), trace: folder("trace.jsonl"),
    // Only what the runtime needs: no variable of the caller's own runtime session leaks in.
    env: { ...privateEnvironment({}), PATH: process.env.PATH, LANG: process.env.LANG ?? "en_US.UTF-8", TERM: "xterm-256color",
      HOME: folder("home"), XDG_CONFIG_HOME: folder("config"), XDG_DATA_HOME: folder("data"), XDG_STATE_HOME: folder("state"), XDG_CACHE_HOME: folder("cache") },
  }
}

// The runtime binary itself. What npm links in node_modules/.bin is the runtime package's launcher
// (or, installed with --ignore-scripts, a placeholder) for the binary of this platform's package;
// that binary is what the checks run and read. The launcher's package names its generation.
async function runtimeBinary(given) {
  const file = await realpath(given).catch(() => { throw new Error(`No runtime binary at ${given}`) })
  const folder = path.dirname(path.dirname(file))
  const owner = path.basename(path.dirname(folder)).startsWith("@") ? `${path.basename(path.dirname(folder))}/${path.basename(folder)}` : path.basename(folder)
  const generation = Object.values(GENERATIONS).find((packages) => packages.package === owner)
  if (!generation) return file
  const platform = `${generation.platformPackage}-${process.platform}-${process.arch}`
  const found = await Promise.all(ancestors(file).map((folder) => path.join(path.basename(folder) === "node_modules" ? folder : path.join(folder, "node_modules"), platform, "bin", RUNTIME.binary))
    .map((binary) => access(binary).then(() => binary, () => undefined)))
  if (!found.some(Boolean)) throw new Error(`${given} is a launcher, and no ${platform} binary was found beside it; pass the binary`)
  return found.find(Boolean)
}

// The plugin API of the candidate's own version, in its generation's package: --plugin-modules, else
// the node_modules folder beside the binary (a candidate installed from npm into a folder of its own).
export async function findPluginModules(candidate, given, version) {
  const name = runtimePackages(version).pluginPackage
  const candidates = given ? [path.resolve(given)] : ancestors(candidate).flatMap((folder) => path.basename(folder) === "node_modules" ? [folder] : [path.join(folder, "node_modules")])
  const found = await Promise.all(candidates.map((folder) => readFile(path.join(folder, name, "package.json"), "utf8").then((text) => JSON.parse(text).version).catch(() => undefined)))
  const index = found.indexOf(version)
  if (index >= 0) return { directory: candidates[index], version: found[index] }
  if (given) throw new Error(`Expected ${name}@${version} in ${candidates[0]}; found ${found[0] ?? "no plugin API"}`)
  const installed = await pluginModules(undefined, version)
  if (installed) return { directory: installed, version }
  throw new Error(`${name}@${version} was not found beside ${candidate}; pass --plugin-modules NODE_MODULES`)
}

// C1: the version, and every flag NurelCode passes listed in the runtime's own help.
async function cliSurface(spawn, version) {
  const help = async (args, name) => { const result = await spawn(args, name, { timeout: 20000 }); return result.stdout + result.stderr }
  const listed = { run: await help([...cli.run({}), "--help"], "run-help"), tui: await help([...cli.tui({}), "--help"], "tui-help") }
  const missing = ["run", "tui"].flatMap((command) => EXPECTATIONS.cli[command].filter((flag) => !new RegExp(`(?:^|\\s|,)${escapeRegExp(flag)}(?=\\s|$)`, "m").test(listed[command])).map((flag) => `${command} ${flag}`))
  if (!/^\d+\.\d+\.\d+/.test(version)) return { ok: false, detail: `--version printed ${JSON.stringify(version)}` }
  return missing.length ? { ok: false, detail: `help does not list ${missing.join(", ")}` } : { ok: true, detail: `${version}; help lists ${[...new Set([...EXPECTATIONS.cli.run, ...EXPECTATIONS.cli.tui])].join(" ")}` }
}

// C2: every variable NurelCode sets is one the candidate reads (its name is in the binary), the
// config content is used and a project's own config is ignored.
async function environment(candidate, spawn, sandbox) {
  const binary = await readFile(candidate)
  const unread = EXPECTATIONS.env.filter((name) => !binary.includes(name))
  const own = path.join(sandbox.project, PROJECT_CONFIG_FILE)
  await writeFile(own, JSON.stringify({ agent: { "verify-project": { mode: "primary", prompt: "Project agent" } } }))
  const resolved = await debugConfig(spawn, { agent: { "verify-content": { mode: "primary", prompt: "Content agent" } } }).finally(() => rm(own, { force: true }))
  const problems = [...unread.length ? [`not read: ${unread.join(", ")}`] : [],
    ...!resolved.agent?.["verify-content"] ? ["the config content's agent is missing"] : [],
    ...resolved.agent?.["verify-project"] ? ["the project's own config was loaded"] : []]
  return problems.length ? { ok: false, detail: problems.join("; ") } : { ok: true, detail: `${EXPECTATIONS.env.length} variables read; config content used, project config ignored` }
}

// C3: the configuration NurelCode builds from a registry loads, and keeps every key it sets.
async function configSchema(spawn, sandbox) {
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  for (const provider of Object.values(registry.providers)) {
    provider.baseURL = "http://verify.invalid/v1"
    for (const model of Object.values(provider.models)) model.id ??= "verify-model"
  }
  const filename = path.join(sandbox.directory, "registry.json")
  await writeFile(filename, JSON.stringify(registry))
  // Without NurelCode's plugins: printing the configuration loads them (C5 covers plugin entries).
  const config = { ...buildConfig(registry, filename, sandbox.project), plugin: [] }
  const resolved = await debugConfig(spawn, config)
  const lost = [
    ...["model", "small_model", "default_agent", "autoupdate", "share", "enabled_providers", "compaction"].filter((key) => JSON.stringify(resolved[key]) !== JSON.stringify(config[key])),
    ...Object.keys(config.agent).filter((name) => !resolved.agent?.[name]).map((name) => `agent ${name}`),
    ...Object.entries(config.provider).flatMap(([id, provider]) => EXPECTATIONS.config.providerOptions.filter((option) => resolved.provider?.[id]?.options?.[option] !== provider.options[option]).map((option) => `provider ${id} ${option}`)),
  ]
  return lost.length ? { ok: false, detail: `not kept: ${lost.join(", ")}` } : { ok: true, detail: `${Object.keys(config).length} keys, ${Object.keys(config.agent).length} agents and provider options kept` }
}

async function debugConfig(spawn, config) {
  const result = await spawn(cli.config(), "debug-config", { env: { config, projectConfig: false }, timeout: 30000, stdout: "file" })
  const text = result.stdout.slice(result.stdout.indexOf("{"))
  if (result.code !== 0 || !text) throw new Error(`the runtime refused the configuration (exit ${result.code}): ${result.stderr.trim().split("\n").at(-1) ?? ""}`)
  // Both supported backends can exit before a large pipe write drains. The
  // regular-file capture above retains the complete JSON before it is parsed.
  return Promise.resolve().then(() => JSON.parse(text)).catch(() => { throw new Error(`the runtime printed only ${text.length} bytes of the configuration`) })
}

// The probe run (C0, C4-C9): one `run` whose scripted provider has the probe agent call
// nurel_probe, then the task tool for a child session, then answer. NurelCode's privacy plugin wraps
// the provider's fetch outermost, as in NurelCode's own configuration.
async function probeRun(spawn, sandbox, { compaction, failures, sessions, stored, shapes }) {
  const config = probeConfig({
    plugin: [[PROBE, { trace: sandbox.trace, provider: "probe", child: "probe-child", compaction, compactionDirectory: path.join(sandbox.project, "compaction-probe"), failures, sessions, stored, shapes }],
      ...STAMPS.map((stamp) => [`${PROBE}?stamp=${stamp}`, { role: "stamp", stamp, provider: "probe", trace: sandbox.trace }]),
      [PRIVACY, {}], [`${PROBE}?boundary`, { role: "boundary", trace: sandbox.trace }]],
  })
  if (failures) {
    config.compaction = { auto: false }
    Object.assign(config.agent, Object.fromEntries(Object.entries(EXPECTATIONS.failures).map(([mode, expected]) => [expected.agent,
      { mode: "subagent", model: "probe/model", prompt: `Run only the ${mode} failure probe.`, permission: { "*": "deny" } }])))
  }
  if (compaction) config.agent[EXPECTATIONS.compaction.agent] = { mode: "subagent", model: "probe/model", prompt: "Run only the automatic compaction probe.", permission: EXPECTATIONS.compaction.agentPermissions }
  if (sessions) config.agent[EXPECTATIONS.sessions.agent] = { mode: "subagent", model: "probe/model", prompt: "Run only the session API probe.", permission: EXPECTATIONS.sessions.agentPermissions }
  const result = await spawn(cli.run({ format: "json", agent: "probe", message: PROBE_MESSAGE }), "probe-run", { env: { config, projectConfig: false }, timeout: 120000 })
  const exited = Date.now()
  const trace = (await readFile(sandbox.trace, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  const outcome = runOutcome({ code: result.code, events: result.stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line)) })
  if (outcome.crashed) throw new Error(`the run crashed (exit ${result.code}): ${result.stderr.trim().split("\n").at(-1) ?? ""}`)
  // The watcher probe opens another Instance; its lifecycle is separate from the root's.
  const probe = trace.filter((entry) => entry.role === "probe" && entry.directory === sandbox.project)
  const main = probe.find((entry) => entry.type === "event" && entry.part?.tool === "nurel_probe")?.sessionID
  return { outcome, trace, probe, main, exited }
}

function probeConfig(extra) {
  return {
    share: "disabled", autoupdate: false, model: "probe/model", small_model: "probe/model", default_agent: "probe", enabled_providers: ["probe"],
    provider: { probe: { name: "probe", npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://probe.invalid/v1", apiKey: "probe", ...providerTimeouts(60000) },
      models: { model: { id: "probe-model", name: "Probe", tool_call: true, reasoning: false, attachment: false, limit: { context: 100000, output: 4096 } } } } },
    agent: {
      probe: { mode: "primary", model: "probe/model", prompt: "Run the probe when asked.", description: "NurelCode runtime probe" },
      "probe-child": { mode: "subagent", model: "probe/model", prompt: "Answer the probe.", description: "The probe's child session" },
    },
    ...extra,
  }
}

// C24: main as `nurelcode run -- run` starts it on a model alone (headless, no team, helper or
// council), with every NurelCode plugin: each tool its system prompt names (promptTools) and each of
// the runtime's own tools its framing names (runtimeTools) is in its request, and it never asks and waits.
async function mainPrompt(spawn, sandbox) {
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.baseURL = "http://verify.invalid/v1"
  delete registry.providers.lan.contextSource
  Object.assign(registry.providers.lan.models.glm, { id: "verify-model", context: 100000, contextMode: "manual" })
  const filename = path.join(sandbox.directory, "prompt-registry.json")
  await writeFile(filename, JSON.stringify(registry))
  const config = buildConfig(registry, filename, sandbox.project, {}, new Set(), { headless: true })
  config.plugin.unshift([`${PROBE}?capture`, { role: "capture", provider: "lan", trace: sandbox.trace }])
  const result = await spawn(cli.run({ format: "json", agent: "nurel", message: "Write hello.txt with a greeting." }), "prompt-run", { env: { config, projectConfig: false }, stdout: "file" })
  const outcome = runOutcome({ code: result.code, events: result.stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line)) })
  const request = (await readFile(sandbox.trace, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    .find((entry) => entry.role === "capture" && entry.type === "prompt")
  if (!request) return { ok: false, detail: `main's model was never asked${outcome.error ? `: ${outcome.error}` : ""}` }
  const named = promptTools(request.system)
  // The skill tool is offered only where a skill exists (src/config.js), and this project has none.
  const unoffered = [...new Set([...named, ...runtimeTools("verify-model").filter((tool) => tool !== SKILL_TOOL)])].filter((tool) => !request.tools.includes(tool))
  const problems = [...unoffered.length ? [`named but not offered: ${unoffered.join(", ")}`] : [],
    .../\bask\b[^.]*\band wait\b/i.test(request.system) ? ["the headless prompt asks and waits"] : [], ...outcome.ok ? [] : [`the run ended in ${outcome.error}`]]
  return problems.length ? { ok: false, detail: problems.join("; ") }
    : { ok: true, detail: `${request.tools.length} tools offered; the system prompt (${request.system.length} characters) names ${named.length}, all offered, and never asks and waits` }
}

// C0: the candidate's version has a profile of its own, and the plugins in the runtime process run
// on it: told the version by the process that started them, and asking the runtime themselves.
export async function capabilityProfile(probed, report) {
  const init = probed.probe.find((entry) => entry.type === "init")
  if (!init) return { ok: false, detail: "the probe plugin never loaded" }
  const expected = { profile: report.profile.profile, version: report.profile.version }
  const differs = (seen) => seen?.profile !== expected.profile || seen?.version !== expected.version
  // Another patch of a profile's minor version has the profile, but not the measurement of the strings
  // NurelCode matches in its output (src/engine/v1/server.js MEASURED).
  const patch = report.profile.version?.split(".").slice(0, 2).join(".") === report.profile.profile
  const problems = [
    ...!report.profile.known && patch ? [`${report.version} was not measured: it runs as runtime ${report.profile.profile}, but the strings NurelCode reads in its output were measured on other versions; run test/runtime-canary.test.js on it (NURELCODE_TEST_OPENCODE) and add it to the measured versions`] : [],
    ...!report.profile.known && !patch ? [`no profile for ${report.version}: ${report.profile.newer ? `newer than every profile, checked as runtime ${report.profile.profile}` : `checked as runtime ${report.profile.profile}`}; measure it and add its profile`] : [],
    ...differs(init.told) ? [`told ${report.version}, the plugins chose runtime ${init.told?.profile} for ${init.told?.version}`] : [],
    ...differs(init.asked) ? [`asking the runtime, the plugins chose runtime ${init.asked?.profile} for ${init.asked?.version}`] : [],
  ]
  return problems.length ? { ok: false, detail: problems.join("; ") } : { ok: true, detail: `${report.version} runs as runtime ${expected.profile}, in the plugins too (told and asked)` }
}

// C4: the plugin's Instance is the working directory, not the directory PWD was inherited from.
async function directoryResolution(probed, sandbox) {
  const init = probed.probe.find((entry) => entry.type === "init") ?? probed.trace.find((entry) => entry.role === "probe" && entry.type === "init")
  if (!init) return { ok: false, detail: "the probe plugin never loaded" }
  return init.directory === sandbox.project ? { ok: true, detail: "the Instance opened the working directory" } : { ok: false, detail: `the Instance opened ${init.directory}, not ${sandbox.project}` }
}

// C5: every hook fired, with at least the payload keys NurelCode reads.
async function hookPayloads(probed) {
  const fired = probed.probe.filter((entry) => entry.type === "hook")
  const names = Object.keys(EXPECTATIONS.payloads)
  const silent = ["configure", ...names].filter((name) => !fired.some((entry) => entry.hook === name))
  const short = names.flatMap((name) => ["input", "output"].flatMap((side) => (EXPECTATIONS.payloads[name][side] ?? [])
    .filter((key) => fired.some((entry) => entry.hook === name) && !fired.some((entry) => entry.hook === name && entry[side].includes(key))).map((key) => `${name} ${side}.${key}`)))
  const problems = [...silent.length ? [`never fired: ${silent.join(", ")}`] : [], ...short.length ? [`missing keys: ${short.join(", ")}`] : [], ...probed.outcome.ok ? [] : [`the run ended in ${probed.outcome.error}`]]
  return problems.length ? { ok: false, detail: problems.join("; ") } : { ok: true, detail: `${names.length + 1} hooks fired with the keys NurelCode reads` }
}

// C6: plugins wrap the provider's fetch in list order, the last outermost; the headers hook and
// the session identifiers NurelCode relies on reach the provider through the privacy wrapper, the
// ones the profile strips do not, and the runtime adds no session identifier the profile does not list.
async function fetchChain(probed) {
  const requests = probed.probe.filter((entry) => entry.type === "request")
  if (!requests.length) return { ok: false, detail: "the provider was never called" }
  const order = [...STAMPS].reverse().join(",")
  const sessionHeaders = [...new Set(requests.flatMap((entry) => entry.headers.filter((name) => /session/i.test(name))))]
  const unknown = sessionHeaders.filter((name) => !CAPABILITIES.sessionHeaders.some((known) => known.toLowerCase() === name.toLowerCase()))
  const leaked = sessionHeaders.filter((name) => strippedHeaders().includes(name.toLowerCase()))
  const problems = [
    ...requests.some((entry) => entry.stamps !== order) ? [`stamps ${[...new Set(requests.map((entry) => entry.stamps))].join(" | ")}, not ${order}`] : [],
    ...requests.some((entry) => entry.probe !== "1") ? ["the headers hook's header did not reach every request"] : [],
    ...EXPECTATIONS.headers.filter((name) => !requests.some((entry) => entry.headers.includes(name))).map((name) => `no ${name}`),
    // NurelCode's generation fetch reads only requests to this path (src/generation-runtime.js).
    ...requests.some((entry) => !new URL(entry.url).pathname.endsWith("/chat/completions")) ? [`a request to ${[...new Set(requests.map((entry) => new URL(entry.url).pathname))].join(", ")}, not /chat/completions`] : [],
    ...unknown.length ? [`unlisted session headers ${unknown.join(", ")}`] : [],
    ...leaked.length ? [`the privacy wrapper let through ${leaked.join(", ")}`] : [],
  ]
  return problems.length ? { ok: false, detail: problems.join("; ") }
    : { ok: true, detail: `${requests.length} requests through ${STAMPS.length} wrappers in order; session headers ${sessionHeaders.join(", ")}${strippedHeaders().length ? `; stripped ${strippedHeaders().join(", ")}` : ""}` }
}

// C10's SDK fields and native wire are validated by its adapter controller. The
// verifier requires all phases from one owned secondary Instance in their order.
export function compactionContract(probed, sandbox) {
  const directory = path.join(sandbox.project, "compaction-probe")
  const records = (probed.trace ?? []).filter((entry) => entry.role === "probe" && entry.type?.startsWith("compaction-") && entry.directory === directory)
  const errors = records.filter((entry) => entry.type === "compaction-error")
  if (errors.length) return { ok: false, detail: errors.map((entry) => entry.detail).join("; ") }
  const phases = ["created", "warmup", "seed", "summary-request", "system", "continuation-request", "result"]
  const steps = phases.map((phase) => records.filter((entry) => entry.type === `compaction-${phase}`))
  if (steps.some((entries) => entries.length !== 1) || records.length !== phases.length)
    return { ok: false, detail: "the compaction probe omitted, repeated or changed a phase" }
  const created = steps[0][0]
  const order = steps.map(([entry]) => records.indexOf(entry))
  if (typeof probed.main !== "string" || !probed.main || created.parentID !== probed.main || typeof created.sessionID !== "string" || !created.sessionID
    || created.sessionID === probed.main || records.some((entry) => entry.sessionID !== created.sessionID) || order.some((index, at) => at > 0 && index <= order[at - 1]))
    return { ok: false, detail: "the compaction probe lost its child or operation order" }
  if (steps[1][0].toolPrefix !== false || steps[2][0].toolPrefix !== true || steps.slice(1, 3).some(([seed]) =>
    EXPECTATIONS.compaction.codecRequired ? typeof seed.codec !== "string" || !seed.codec || seed.parity !== true : seed.codec !== null || seed.parity !== null))
    return { ok: false, detail: "the normal wire did not prove the active profile's compaction codec" }
  return { ok: true, detail: `automatic marker, summary and continuation; rewritten system reaches the wire${EXPECTATIONS.compaction.codecRequired ? "; normal wire codec parity" : ""}` }
}

// C13 binds C5's SDK snapshot to the running tool and C10's to its actual child.
// Shape keys and native predicates stay in the adapter; no second process runs.
export function storedShapes(probed, sandbox) {
  const running = (probed.probe ?? []).filter((entry) => entry.type?.startsWith("stored-"))
  const directory = path.join(sandbox.project, "compaction-probe")
  const compacted = (probed.trace ?? []).filter((entry) => entry.role === "probe" && entry.directory === directory && entry.type === "compaction-result")
  const created = (probed.trace ?? []).filter((entry) => entry.role === "probe" && entry.directory === directory && entry.type === "compaction-created")
  if (running.some((entry) => entry.type === "stored-error")) return { ok: false, detail: running.filter((entry) => entry.type === "stored-error").map((entry) => entry.detail).join("; ") }
  if (running.length !== 1 || running[0].type !== "stored-result" || compacted.length !== 1 || created.length !== 1)
    return { ok: false, detail: "the tool or compaction SDK snapshot is missing, repeated or changed" }
  if (typeof probed.main !== "string" || !probed.main || running[0].sessionID !== probed.main || running[0].directory !== sandbox.project
    || typeof running[0].messageID !== "string" || !running[0].messageID || typeof running[0].callID !== "string" || !running[0].callID
    || typeof compacted[0].sessionID !== "string" || !compacted[0].sessionID || compacted[0].sessionID === probed.main
    || created[0].sessionID !== compacted[0].sessionID || created[0].parentID !== probed.main)
    return { ok: false, detail: "the SDK snapshots lost their running tool, directory or compaction child" }
  return storedMessageShapes(running[0], compacted[0])
}

// C22: every neutral observation comes from the same fresh child of the probe,
// in order, with one distinct fork. SDK response validation lives in the adapter.
export function sessionAPI(probed, sandbox) {
  const records = (probed.probe ?? []).filter((entry) => entry.type?.startsWith("session-api-"))
  const errors = records.filter((entry) => entry.type === "session-api-error")
  if (errors.length) return { ok: false, detail: errors.map((entry) => entry.detail).join("; ") }
  const phases = ["created", "permissions", "prompt", "todo", "fork", "idle"]
  const steps = phases.map((phase) => records.filter((entry) => entry.type === `session-api-${phase}`))
  if (steps.some((entries) => entries.length !== 1) || records.some((entry) => ![...phases, "busy"].some((phase) => entry.type === `session-api-${phase}`)))
    return { ok: false, detail: "the session API probe omitted, repeated or changed a phase" }
  const created = steps[0][0]
  const ordered = steps.map(([entry]) => records.indexOf(entry))
  if (typeof probed.main !== "string" || !probed.main || created.parentID !== probed.main || created.directory !== sandbox.project
    || typeof created.sessionID !== "string" || !created.sessionID || created.sessionID === probed.main
    || records.some((entry) => entry.sessionID !== created.sessionID) || ordered.some((index, at) => at > 0 && index <= ordered[at - 1]))
    return { ok: false, detail: "the session API probe lost its child, directory or operation order" }
  const busy = records.filter((entry) => entry.type === "session-api-busy")
  if (!busy.length || busy.some((entry) => records.indexOf(entry) <= ordered[1] || records.indexOf(entry) >= ordered[2])
    || typeof steps[2][0].userID !== "string" || !steps[2][0].userID || typeof steps[4][0].forkID !== "string" || !steps[4][0].forkID
    || [probed.main, created.sessionID].includes(steps[4][0].forkID))
    return { ok: false, detail: "the session API probe has no bound prompt, generating status or distinct fork" }
  return { ok: true, detail: "create permissions, caller message ID, completed prompt, written todo, copied fork and busy/idle status" }
}

// C11: child-session results came from the four scripted failures, and the transcript
// adapter classifies their actual stored assistants. No result can stand in for another
// session, and an abort counts only after the runtime observed streamed text.
export function failureKinds(probed) {
  const records = probed.probe ?? []
  const targets = records.filter((entry) => entry.type === "failure-target")
  const problems = [
    ...records.filter((entry) => entry.type?.startsWith("failure-") && !Object.hasOwn(EXPECTATIONS.failures, entry.case ?? ""))
      .map(() => "an unknown failure case was recorded"),
    ...new Set(targets.map((entry) => entry.sessionID)).size !== targets.length ? ["failure cases reused a child session"] : [],
    ...Object.entries(EXPECTATIONS.failures).flatMap(([mode, expected]) => failureProblems(records, probed.main, mode, expected)),
  ]
  return problems.length ? { ok: false, detail: problems.join("; ") }
    : { ok: true, detail: "4 stored failure kinds: aborted after output, overflow, api (500), filtered" }
}

function failureProblems(records, parent, mode, expected) {
  const own = records.filter((entry) => entry.case === mode)
  const failures = own.filter((entry) => entry.type === "failure-probe-error")
  if (failures.length) return [`${mode}: ${failures.map((entry) => entry.detail).join(", ")}`]
  const targets = own.filter((entry) => entry.type === "failure-target")
  if (typeof parent !== "string" || !parent || targets.length !== 1 || typeof targets[0].sessionID !== "string" || !targets[0].sessionID
    || targets[0].sessionID === parent || targets[0].parentID !== parent) return [`${mode}: no distinct bound child session`]
  const sessionID = targets[0].sessionID
  const requests = own.filter((entry) => entry.type === "failure-request")
  const status = mode === "overflow" ? 400 : mode === "api" ? 500 : 200
  if (!requests.length || requests.some((entry) => entry.sessionID !== sessionID || entry.status !== status)) return [`${mode}: no matching scripted request`]
  const results = own.filter((entry) => entry.type === "failure-result")
  if (results.length !== 1 || results[0].sessionID !== sessionID || results[0].info?.sessionID !== sessionID
    || typeof results[0].info.id !== "string" || !results[0].info.id || !transcript.isComplete(results[0].info)) return [`${mode}: no completed stored assistant for its child`]
  const observed = transcript.failure(results[0].info)
  if (observed?.kind !== expected.kind || expected.status !== undefined && observed.status !== expected.status)
    return [`${mode}: transcript.failure returned ${JSON.stringify(observed)}, expected ${expected.kind}${expected.status === undefined ? "" : ` (${expected.status})`}`]
  if (mode === "aborted") {
    const output = records.findIndex((entry) => entry.type === "failure-output" && entry.case === mode && entry.sessionID === sessionID)
    const aborted = records.findIndex((entry) => entry.type === "failure-abort" && entry.case === mode && entry.sessionID === sessionID && entry.accepted === true)
    if (output < 0 || aborted <= output || records.indexOf(results[0]) <= output) return [`${mode}: no observed output followed by an accepted abort`]
  }
  return []
}

// C25's private repository: the project is its subfolder app, holding twins (notes.txt and a/notes.txt)
// with different edits, a file the repository does not track, and an edit outside the project. Its
// changes are what the Changes view lists for the project, by project name.
export const FILES_PROJECT = {
  folder: "app",
  committed: { "app/notes.txt": "project notes\n", "app/a/notes.txt": "nested notes\n", "outside.txt": "outside the project\n" },
  edited: { "app/notes.txt": "project notes\nproject edit\n", "app/a/notes.txt": "nested notes\nnested edit\n", "outside.txt": "outside the project, edited\n", "app/new.txt": "not tracked\n" },
  changes: [
    { path: "a/notes.txt", status: "modified", added: 1, removed: 0 },
    { path: "new.txt", status: "untracked", added: 1, removed: 0 },
    { path: "notes.txt", status: "modified", added: 1, removed: 0 },
  ],
  twins: ["notes.txt", "a/notes.txt"],
  untracked: "new.txt",
}

// C25: the Files panel and Changes view as a TUI attached from another machine reads them: through
// the candidate's own SDK client, against its server, in FILES_PROJECT. Measured: the VCS status names
// the project's changes alone, by repository name; the paths map them to project names
// (readChanges); the git-mode diff holds each twin's own patch, the lines local git reads (readDiff);
// and a folder outside git is no repository. Read this way NurelCode knows less than local git, by
// design: no staging (a file staged and edited again is one change against HEAD, and a staged new
// file is untracked), no upstream, and an untracked file's patch is empty when the project is a
// subfolder of its repository, as the runtime reads the file by its repository name from the project
// folder. The check reports that patch as observed, and the file status route too: a stub in 1.19.4
// that lists no file, which NurelCode no longer reads.
async function filesAPI(run, candidate, base, sandbox, plugins, version) {
  const repository = path.join(sandbox.directory, "files-repository")
  const project = path.join(repository, FILES_PROJECT.folder)
  const plain = path.join(sandbox.directory, "files-plain")
  const write = (folder, files) => Promise.all(Object.entries(files).map(async ([file, text]) => {
    await mkdir(path.dirname(path.join(folder, file)), { recursive: true })
    await writeFile(path.join(folder, file), text)
  }))
  const git = (...args) => run(gitBinary(), ["-c", "user.name=NurelCode", "-c", "user.email=verify@nurelcode.invalid", "-c", "commit.gpgsign=false", ...args],
    { cwd: repository, env: { ...base, GIT_CONFIG_NOSYSTEM: "1" } }, { name: `files-git-${args[0]}`, timeout: 15000 })
  await write(repository, FILES_PROJECT.committed)
  await write(plain, { "plain.txt": "outside git\n" })
  await git("init", "-q", "-b", "main")
  await git("add", "-A")
  await git("commit", "-q", "-m", "NurelCode files probe")
  await write(repository, FILES_PROJECT.edited)
  const password = randomUUID()
  const port = await freePort()
  const client = await sdkClient(plugins.directory, version, { url: `http://127.0.0.1:${port}`, password })
  const trace = path.join(sandbox.directory, "files-observation.json")
  const observation = { started: performance.now(), output: "", listening: Promise.withResolvers(), events: [] }
  const note = (operation, state) => observation.events.push({ atMs: Math.round(performance.now() - observation.started), operation, state })
  const stop = new AbortController()
  const served = run(candidate, cli.serve({ hostname: "127.0.0.1", port }), { cwd: sandbox.project,
    env: runtimeEnv({ ...base, ...serverPassword(password) }, { cwd: sandbox.project, config: probeConfig({}), projectConfig: false }) },
  { name: "files-serve", timeout: 90000, anyExit: true, stop: stop.signal, onStdout: (chunk) => {
    if (observation.announced) return
    observation.output += chunk
    observation.announced = cli.listening(observation.output)
    if (!observation.announced) return
    note("server", "listening")
    observation.listening.resolve()
  } }).then((result) => ({ result }), (error) => ({ error }))
  // A server that ends before C25 stops it, or exits at the stop with a code of its own, failed,
  // however well it answered first; it is given a moment to end after its last answer.
  try {
    await servedObservation(observation.listening.promise, () => filesObservation(client, project, { observe: note }), served, trace)
    const grade = filesContract(await observeFiles(client, { repository, project, plain, elsewhere: path.join(sandbox.directory, "elsewhere") }))
    await setTimeout(250)
    stop.abort()
    const outcome = await served
    const clean = outcome.result && !outcome.result.exitedFirst && ([0, 143].includes(outcome.result.code) || outcome.result.signal === "SIGTERM")
    if (clean || !grade.ok) return grade
    return { ok: false, detail: `the runtime's server ${outcome.result?.exitedFirst ? "exited before C25 stopped it" : "did not end cleanly at its stop"}: ${outcome.error?.message.split("\n")[0] ?? `exit ${outcome.result.code ?? outcome.result.signal}`}` }
  } finally {
    stop.abort()
    await served
    // Fixed operation names and states only: enough to place the server's announcement and tell a
    // completed route from a stalled one, without copying paths, bodies or credentials.
    await writeFile(trace, JSON.stringify({ events: observation.events }, null, 2) + "\n", { flag: "wx", mode: 0o600 })
  }
}

// What C25 grades, read through `client` as NurelCode reads it, from `elsewhere`, a folder this
// machine does not hold, as a TUI attached from another machine does; each twin also through local
// git in `project`, which this machine holds.
export async function observeFiles(client, places) {
  const root = path.join(places.elsewhere, FILES_PROJECT.folder)
  const remote = (file, status) => readDiff({ root, client, directory: places.project, path: file, status })
  return { repository: places.repository, project: places.project, paths: await filesObservation(client, places.project),
    changes: await readChanges({ root, client, directory: places.project }),
    diffs: await Promise.all(FILES_PROJECT.twins.map(async (file) => ({ file, remote: await remote(file, "modified"), local: await readDiff({ root: places.project, path: file }) }))),
    untracked: await remote(FILES_PROJECT.untracked, "untracked"),
    sentinel: await readChanges({ root: path.join(places.elsewhere, path.basename(places.plain)), client, directory: places.plain }) }
}

// C25's grade of what observeFiles read in FILES_PROJECT.
export function filesContract(observed) {
  const named = observed.paths.status.map((item) => item.file).sort()
  const expected = FILES_PROJECT.changes.map((change) => `${FILES_PROJECT.folder}/${change.path}`)
  const rows = observed.changes.files.map((file) => ({ path: file.path, status: file.status, added: file.added, removed: file.removed })).sort((a, b) => a.path < b.path ? -1 : 1)
  const lines = (diff) => diff.hunks.flatMap((hunk) => hunk.lines.map((line) => ({ kind: line.kind, old: line.old, new: line.new, text: line.text })))
  const shown = (list) => list.map((row) => `${row.path} (${row.status} +${row.added} -${row.removed})`).join(", ") || "nothing"
  const problems = [
    ...observed.paths.worktree !== observed.repository || observed.paths.directory !== observed.project
      ? [`path.get placed the project at ${observed.paths.directory} in ${observed.paths.worktree}, not at ${observed.project} in ${observed.repository}`] : [],
    ...!isDeepStrictEqual(named, expected) ? [`vcs.status named ${named.join(", ") || "nothing"}, not ${expected.join(", ")}`] : [],
    ...observed.changes.repo !== true || !isDeepStrictEqual(rows, FILES_PROJECT.changes)
      ? [`the Changes view lists ${observed.changes.repo ? shown(rows) : "no repository"}, not ${shown(FILES_PROJECT.changes)}`] : [],
    ...observed.diffs.filter((diff) => diff.remote.unavailable || !lines(diff.local).length || !isDeepStrictEqual(lines(diff.remote), lines(diff.local)))
      .map((diff) => `${diff.file}'s diff ${diff.remote.unavailable ? `is unavailable: ${diff.remote.unavailable}` : "is not its own patch as local git reads it"}`),
    ...observed.sentinel.repo !== false ? ["a folder outside git reads as a repository"] : [],
  ]
  if (problems.length) return { ok: false, detail: problems.join("; ") }
  const listed = observed.paths.fileStatus
  return { ok: true, detail: `${named.length} changes by repository name, by project name ${rows.map((row) => row.path).join(", ")}; ${FILES_PROJECT.twins.join(" and ")} each get their own patch, `
    + `as local git reads it; a folder outside git is no repository. Observed: ${typeof listed === "number" ? `file.status lists ${listed} file${listed === 1 ? "" : "s"} (unused; 1.19.4's lists none)` : `file.status failed (unused): ${listed}`}, `
    + `${FILES_PROJECT.untracked}'s patch ${lines(observed.untracked).length ? "holds its lines" : "is empty"} in a subfolder project` }
}

// The initial observation, asked once the server announces it handles requests (cli.listening): its
// port accepts connections earlier, and a request accepted then is never answered, which would hold
// C25 until the server's deadline. After the announcement only that deadline bounds the observation,
// and the trace shows a stalled route beside the completed ones.
async function servedObservation(listening, ask, served, trace) {
  const ended = (outcome) => outcome.error?.message.split("\n")[0] ?? `exit ${outcome.result.code}, ${outcome.result.stderr.trim().split("\n").at(-1) ?? ""}`
  const early = await Promise.race([listening.then(() => undefined), served])
  if (early) throw new Error(`the runtime's server ended before it announced it was listening: ${ended(early)}; operation trace: ${trace}`)
  const outcome = await Promise.race([ask().then((value) => ({ value }), (error) => ({ error })), served.then((over) => ({ over }))])
  if (outcome.over) throw new Error(`the runtime's server ended before its initial Files and Changes API observation completed: ${ended(outcome.over)}; operation trace: ${trace}`)
  if (outcome.error) throw new Error(`the runtime's initial Files and Changes API observation failed: ${outcome.error.message}; operation trace: ${trace}`)
  return outcome.value
}

// C30: what nurelcode sessions prune and a launch's tidying rely on to delete sessions
// (src/sessions.js): a server with none of the user's plugins (`serve --pure`, listed in its help),
// answering GET /session/status and deleting a session and its row through DELETE /session/{id}, which
// answers 404 for one not there; and the engine's deleteSession, through the plugin SDK as a plugin's
// client is, deleting a session and taking one not there (the SDK's { error } with that 404) as gone.
async function sessionDeletion(run, candidate, base, sandbox, plugins, version) {
  const help = await run(candidate, [cli.serve({ hostname: "127.0.0.1", port: 0 })[0], "--help"], { cwd: sandbox.project, env: runtimeEnv(base, { cwd: sandbox.project }) },
    { name: "serve-help", timeout: 20000, anyExit: true })
  const unlisted = EXPECTATIONS.cli.serve.filter((flag) => !new RegExp(`(?:^|\\s|,)${escapeRegExp(flag)}(?=\\s|$)`, "m").test(help.stdout + help.stderr))
  const password = randomUUID()
  const port = await freePort()
  const url = `http://127.0.0.1:${port}`
  const stop = new AbortController()
  const output = { text: "", listening: Promise.withResolvers() }
  const served = run(candidate, [...cli.serve({ hostname: "127.0.0.1", port }), ...EXPECTATIONS.cli.serve], { cwd: sandbox.project,
    env: runtimeEnv({ ...base, ...serverPassword(password) }, { cwd: sandbox.project, projectConfig: false }) },
  { name: "deletion-serve", timeout: 90000, anyExit: true, stop: stop.signal, onStdout: (chunk) => {
    output.text += chunk
    if (cli.listening(output.text)) output.listening.resolve()
  } }).then((result) => ({ result }), (error) => ({ error }))
  try {
    const early = await Promise.race([output.listening.promise.then(() => undefined), served])
    if (early) return { ok: false, detail: `serve ${EXPECTATIONS.cli.serve.join(" ")} ended before it listened: ${early.error?.message.split("\n")[0] ?? `exit ${early.result.code}`}` }
    const authorization = serverAuthorization(password)
    const ask = (method, route, body) => fetch(`${url}${route}`, { method, headers: { authorization, ...body ? { "content-type": "application/json" } : {} }, body: body && JSON.stringify(body) })
    const status = await ask("GET", "/session/status")
    const statuses = status.ok ? await status.json() : undefined
    const [routed, planned] = await Promise.all(["route probe", "client probe"].map(async (title) => (await ask("POST", "/session", { title })).json()))
    const deleted = await ask("DELETE", `/session/${encodeURIComponent(routed.id)}`)
    const again = await ask("DELETE", `/session/${encodeURIComponent(routed.id)}`)
    const sdk = path.join(plugins.directory, runtimePackages(version).sdkPackage)
    const manifest = JSON.parse(await readFile(path.join(sdk, "package.json"), "utf8"))
    const { createOpencodeClient } = await import(pathToFileURL(path.join(sdk, manifest.exports["./client"].import)).href)
    const client = createOpencodeClient({ baseUrl: url, headers: { authorization } })
    const removed = await deleteSession(client, planned.id)
    const missing = await deleteSession(client, planned.id)
    const stored = await Promise.all([routed, planned].map((session) => storedSession(runtimeDatabase(base).active, session.id)))
    const problems = [
      ...unlisted.length ? [`serve --help does not list ${unlisted.join(", ")}`] : [],
      ...!statuses || typeof statuses !== "object" || Array.isArray(statuses) ? [`GET /session/status answered ${status.status}, not a status table`] : [],
      ...!deleted.ok ? [`DELETE /session/{id} answered ${deleted.status}`] : [],
      ...again.status !== EXPECTATIONS.sdkErrors.missingSession ? [`DELETE /session/{id} of a session not there answered ${again.status}, not ${EXPECTATIONS.sdkErrors.missingSession}`] : [],
      ...removed ? [`deleteSession did not delete a session: ${removed}`] : [],
      ...missing ? [`deleteSession took a session not there for a failure: ${missing}`] : [],
      ...stored.some(Boolean) ? ["a deleted session is still in the database"] : [],
    ]
    return problems.length ? { ok: false, detail: problems.join("; ") }
      : { ok: true, detail: `serve ${EXPECTATIONS.cli.serve.join(" ")} listed and answering; GET /session/status a table; DELETE /session/{id} removes its row, ${again.status} once gone; deleteSession deletes through the SDK and takes one not there as gone` }
  } finally {
    stop.abort()
    await served
  }
}

// A port free on this machine now, for a server the candidate starts.
function freePort() {
  return new Promise((resolve, reject) => {
    const server = new Server().once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

// C6t: the declared provider timeout bounds a request, and the candidate bounds the phases
// (headers, chunks) only where CAPABILITIES.providerTimeouts says so. A request that first waits in
// a queue longer than its bound (a team lane's, behind sendTimeouts) still runs, and is bounded
// from when it is sent.
async function providerTimeoutBounds(spawn, sandbox) {
  const attempt = async (name, options, probe) => {
    const trace = path.join(sandbox.directory, `${name}.jsonl`)
    const config = probeConfig({ plugin: [[PROBE, { trace, provider: "probe", textOnly: true, ...probe }]] })
    config.provider.probe.options = { ...config.provider.probe.options, timeout: undefined, ...options }
    const result = await spawn(cli.run({ format: "json", agent: "probe", message: "Answer the timeout probe." }), name, { env: { config, projectConfig: false }, timeout: 30000 })
    const requests = (await readFile(trace, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.type === "request" && entry.tools.length)
    if (!requests.length) throw new Error(`${name}: the provider was never called`)
    return { ...requests.find((entry) => entry.delayed) ?? requests[0], outcome: runOutcome({ code: result.code, events: result.stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line)) }) }
  }
  const bound = await attempt("timeout-bound", providerTimeouts(1500), { delayMs: 4000 })
  const phases = await attempt("timeout-phases", { timeout: 8000, ...phaseTimeouts(1000) }, { delayMs: 2500 })
  const queued = await attempt("timeout-queued", providerTimeouts(1500), { queueMs: 2500 })
  const sent = await attempt("timeout-queued-slow", providerTimeouts(1500), { queueMs: 2500, delayMs: 4000 })
  const observed = phases.aborted ? "phases" : "request"
  const problems = [...!bound.aborted || bound.after < 1400 || bound.after > 3900 ? [`a 1500 ms bound ${bound.aborted ? `ended the request after ${bound.after} ms` : "never ended a 4000 ms wait"}`] : [],
    ...observed !== CAPABILITIES.providerTimeouts ? [`the runtime bounds ${observed === "phases" ? `headers on their own (ended at ${phases.after} ms)` : "only the whole request"}; CAPABILITIES.providerTimeouts is "${CAPABILITIES.providerTimeouts}"`] : [],
    ...!queued.outcome.ok ? [`a request queued 2500 ms behind a 1500 ms bound ended in ${queued.outcome.error ?? "a crash"}`] : [],
    ...!sent.aborted || sent.after < 1400 || sent.after > 3900 ? [`after its queue, a 1500 ms bound ${sent.aborted ? `ended the request ${sent.after} ms after it was sent` : "never ended a 4000 ms wait"}`] : []]
  return problems.length ? { ok: false, detail: problems.join("; ") }
    : { ok: true, detail: `a 1500 ms bound ended the request after ${bound.after} ms; bounds: ${observed}; queued 2500 ms, a request still ran, and was bounded ${sent.after} ms after it was sent` }
}

// C27: what the reply path relies on of the runtime's retries and its wait between chunks, each on the
// conversation's first answer (the probe's options.script): a stream reset with code ECONNRESET, as
// NurelCode ends a reply past that wait (chunkWaitError), is sent again; one that breaks in the words
// of a failure NurelCode makes final is not, as its retry predicate is RETRIED_PATTERNS'
// (src/engine/v1/server.js retriedWords); a 503's retry-after-ms is honoured (src/generation-runtime.js
// promptRetry); a 400 whose code alone is context_length_exceeded is an overflow; and comments alone keep
// a reply within the wait between chunks (src/reply-stream.js ARRIVING, the extend keepalive).
async function retryContract(spawn, sandbox) {
  // Longer than the runtime's own first wait before a retry (2 s): a gap this long is the hint's alone.
  const retryAfterMs = 5000
  const attempt = async (name, script, options = {}) => {
    const trace = path.join(sandbox.directory, `${name}.jsonl`)
    const config = probeConfig({ plugin: [[PROBE, { trace, provider: "probe", textOnly: true, script, retryAfterMs }]], compaction: { auto: false } })
    config.provider.probe.options = { ...config.provider.probe.options, ...options }
    const result = await spawn(cli.run({ format: "json", agent: "probe", message: "Answer the retry probe." }), name, { env: { config, projectConfig: false }, timeout: 30000 })
    const requests = (await readFile(trace, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.type === "request" && entry.tools.length)
    const events = result.stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line))
    return { requests, outcome: runOutcome({ code: result.code, events }), error: events.findLast((event) => event.type === "error")?.error }
  }
  const reset = await attempt("retry-reset", "reset")
  const final = await attempt("retry-final", "final")
  const hinted = await attempt("retry-after-ms", "retry-after")
  const overflow = await attempt("retry-overflow", "overflow")
  const comments = await attempt("retry-comments", "comments", phaseTimeouts(1000))
  const gap = hinted.requests.length > 1 ? hinted.requests[1].at - hinted.requests[0].at : undefined
  const problems = [
    ...reset.requests.length < 2 || !reset.outcome.ok ? [`a stream reset with code ECONNRESET was not sent again (${reset.requests.length} requests, ${reset.outcome.error ?? "no error"})`] : [],
    ...final.requests.length !== 1 || final.outcome.ok ? [`a stream that broke in NurelCode's final words was sent again (${final.requests.length} requests): the retry predicate is no longer RETRIED_PATTERNS'`] : [],
    ...gap === undefined || gap < retryAfterMs || !hinted.outcome.ok ? [`a 503 asking retry-after-ms ${retryAfterMs} was ${gap === undefined ? "not sent again" : `sent again after ${gap} ms`}`] : [],
    ...overflow.error?.name !== OVERFLOW_FAILURE ? [`a 400 with code context_length_exceeded ended as ${overflow.error?.name ?? "no error"}, not an overflow`] : [],
    ...comments.requests.length !== 1 || !comments.outcome.ok ? [`comments alone did not keep a reply within a 1000 ms wait between chunks (${comments.requests.length} requests, ${comments.outcome.error ?? "no error"})`] : [],
  ]
  return problems.length ? { ok: false, detail: problems.join("; ") }
    : { ok: true, detail: `a reset is sent again, final words are not; retry-after-ms ${retryAfterMs} waited ${gap} ms; context_length_exceeded is an overflow; comments keep a 1000 ms chunk wait` }
}

// C12: a turn a plugin refuses ends as the session's failure, not a crash (runOutcome), with the
// exit status CAPABILITIES.runErrorExit names; the runtime prints the refusal's reason itself only
// where CAPABILITIES.hookErrors says so, and through hooks() the reason reaches the caller anyway.
async function refusedTurns(spawn, sandbox) {
  const attempt = async (name, raw) => {
    const message = `NurelCode probe refused this turn (${name})`
    const config = probeConfig({ plugin: [[PROBE, { trace: path.join(sandbox.directory, `${name}.jsonl`), provider: "probe", textOnly: true }], [`${PROBE}?refuse`, { role: "refuse", message, raw }]] })
    const result = await spawn(cli.run({ format: "json", agent: "probe", message: "Answer the refusal probe." }), name, { env: { config, projectConfig: false }, timeout: 30000 })
    const events = result.stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line))
    return { code: result.code, shown: result.stderr.includes(message), outcome: runOutcome({ code: result.code, events }), failed: events.some((event) => event.type === "error") }
  }
  const raw = await attempt("refused-raw", true)
  const wrapped = await attempt("refused", false)
  const observed = { runErrorExit: raw.failed && raw.code === 1, hookErrors: raw.shown ? "stderr" : "hidden" }
  const problems = [
    ...[raw, wrapped].some((result) => result.outcome.crashed || result.outcome.ok) ? [`a refused turn ${raw.outcome.crashed ? `looked like a crash (exit ${raw.code})` : "looked like success"}`] : [],
    ...Object.entries(observed).filter(([name, value]) => CAPABILITIES[name] !== value).map(([name, value]) => `the runtime's behaviour is ${name} ${JSON.stringify(value)}; CAPABILITIES.${name} is ${JSON.stringify(CAPABILITIES[name])}`),
    ...!wrapped.shown ? ["through hooks(), the refusal's reason did not reach the caller"] : [],
  ]
  return problems.length ? { ok: false, detail: problems.join("; ") }
    : { ok: true, detail: `a refused turn exits ${raw.code} as the session's failure; the runtime ${raw.shown ? "prints" : "hides"} its reason${raw.shown ? "" : ", NurelCode shows it"}` }
}

// C7: what a tool's string result leaves of the metadata it set, and a part rewritten through the
// plugin client (writePart) reaching the session.
async function toolMetadata(probed) {
  const parts = probed.probe.filter((entry) => entry.type === "event" && entry.part?.tool === "nurel_probe")
  const finished = parts.findLast((entry) => entry.part.status === "completed")
  if (!finished) return { ok: false, detail: "nurel_probe never completed" }
  const observed = finished.part.metadata.includes("probe") ? "merged" : "replaced"
  const running = parts.some((entry) => entry.part.status === "running" && entry.part.metadata.includes("probe"))
  const write = probed.probe.find((entry) => entry.type === "write-part")
  const shown = parts.some((entry) => entry.part.title === "probe part written")
  const problems = [...!running ? ["the running probe never stored its metadata update"] : [],
    ...observed !== CAPABILITIES.toolMetadata ? [`a string result's metadata is ${observed}; CAPABILITIES.toolMetadata is "${CAPABILITIES.toolMetadata}"`] : [],
    ...!write?.written || !shown ? [`writePart ${!write?.found ? "found no running part" : !write.written ? "was refused" : "never reached the session's events"}`] : []]
  return problems.length ? { ok: false, detail: problems.join("; ") } : { ok: true, detail: `metadata ${observed}; a running part rewritten through ${EXPECTATIONS.routes.writePart.split(" ")[0]}` }
}

// C8: the task tool runs a child session of the calling one, names it in the part's metadata, and
// hands plugins its child's final answer inside EXPECTATIONS.output.taskResult, which src/task-plugin.js
// reads (transcript.taskAnswer) to tell a child that answered nothing.
export async function childSession(probed) {
  const task = probed.probe.findLast((entry) => entry.type === "event" && entry.part?.tool === "task" && entry.part.status === "completed")
  if (!task) return { ok: false, detail: "the task call never completed" }
  const child = task.part.sessionId
  const session = probed.probe.find((entry) => entry.session?.id === child)?.session
  const answered = probed.probe.some((entry) => entry.type === "request" && entry.child)
  const output = probed.probe.findLast((entry) => entry.type === "task-output")?.output
  const problems = [...!child ? ["the task part's metadata names no session"] : [], ...session?.parentID !== probed.main ? [`the child's parent is ${session?.parentID}, not ${probed.main}`] : [], ...!answered ? ["the child never sent a request"] : [],
    ...transcript.taskAnswer(output) !== CHILD_ANSWER ? [`the task result does not carry the child's answer between ${EXPECTATIONS.output.taskResult.join(" and ")} (${output === undefined ? "no task result reached the plugin" : JSON.stringify(output.slice(0, 200))})`] : []]
  return problems.length ? { ok: false, detail: problems.join("; ") } : { ok: true, detail: `child ${child} of ${probed.main}` }
}

// C28: what NurelCode's plugins set and read of a turn, on the probe's (src/runtime-probe/probe-plugin.js
// shapes): reasoningEffort and maxOutputTokens set in chat.params reach the request as reasoning_effort
// and max_tokens (src/effort-plugin.js, src/output-plugin.js); chat.params names the turn's message
// (src/user-waiting-plugin.js); a history's first message names its session (src/resume-plugin.js); the
// system prompt holds the environment block src/cache-layout.js moves; a reply streams its text as
// message.part.delta pieces (transcript.streamedText) and its session goes idle by a session.status
// event (src/cut-off-plugin.js); a tool call streamed as one tool_calls[0] delta with its id runs (the
// probe's own, as NurelCode's reply path synthesizes one); the runtime lists its compaction, title and
// summary agents (transcript.isSummary, isAuxiliaryAgent); a page of messages carries the cursor to the
// page before it (transcript.messagePage's x-next-cursor); and a message sent again under its message id
// and part id replaces the first (src/cut-off-plugin.js sending its continue again).
export function turnShapes(probed) {
  const shapes = probed.probe.find((entry) => entry.type === "shapes")
  if (!shapes) return { ok: false, detail: "the probe's tool never read the runtime's routes" }
  const expected = EXPECTATIONS.shapes
  const asked = probed.probe.filter((entry) => entry.type === "request" && entry.tools.length && !entry.child)
  const seen = (type, test = () => true) => probed.probe.some((entry) => entry.type === type && test(entry))
  const every = (type, test) => seen(type) && probed.probe.filter((entry) => entry.type === type).every(test)
  const missing = expected.agents.filter((name) => !shapes.agents.includes(name))
  const problems = [
    ...!asked.length ? ["no conversation request reached the provider"] : [],
    ...asked.some((entry) => entry.effort !== expected.effort) ? [`reasoningEffort ${expected.effort} reached the request as reasoning_effort ${[...new Set(asked.map((entry) => entry.effort))].join(", ")}`] : [],
    ...asked.some((entry) => entry.maxTokens !== expected.maxOutputTokens) ? [`maxOutputTokens ${expected.maxOutputTokens} reached the request as ${[...new Set(asked.map((entry) => entry.maxTokens))].join(", ")}`] : [],
    ...!every("sampling", (entry) => entry.messageID) ? ["chat.params did not name the turn's message (input.message.id)"] : [],
    ...!every("history", (entry) => entry.sessionID) ? ["a history's first message did not name its session (info.sessionID)"] : [],
    ...!seen("system", (entry) => entry.environment) ? ["no system prompt held the environment block src/cache-layout.js moves"] : [],
    ...!seen("event", (entry) => entry.delta) ? ["no reply text streamed as message.part.delta pieces"] : [],
    ...!seen("event", (entry) => entry.idle) ? ["no session.status event said a session went idle"] : [],
    ...!seen("hook", (entry) => entry.hook === "tools") ? ["the probe's tool call, one tool_calls[0] delta with its id, never ran"] : [],
    ...missing.length ? [`the runtime lists no ${missing.join(", ")} agent (it lists ${shapes.agents.join(", ") || "none"})`] : [],
    ...!shapes.cursor || shapes.page !== 1 ? [`a page of one message ${shapes.page === 1 ? "carried no cursor to the page before it (x-next-cursor)" : `held ${shapes.page ?? "no"} messages`}`] : [],
    ...!isDeepStrictEqual(shapes.replaced, [{ id: true, text: "second" }]) ? [`a message sent again under its ids did not replace the first: it holds ${JSON.stringify(shapes.replaced ?? "nothing")}`] : [],
  ]
  return problems.length ? { ok: false, detail: problems.join("; ") }
    : { ok: true, detail: `reasoning_effort and max_tokens reach the request; message ids, deltas, idle status and a one-delta tool call as read; agents ${expected.agents.join(", ")}; paged; a message sent again is replaced` }
}

// C29: each of the runtime's words NurelCode matches with nothing cheaper to measure them by is in its
// binary, as C2 finds the variables it reads.
export async function runtimeWords(candidate) {
  const binary = await readFile(candidate)
  const missing = Object.entries(EXPECTATIONS.words).flatMap(([name, words]) => [words].flat().filter((word) => !binary.includes(word)).map((word) => `${name} ${JSON.stringify(word.split("\n")[0])}`))
  return missing.length ? { ok: false, detail: `not in the runtime: ${missing.join("; ")}` }
    : { ok: true, detail: `${Object.values(EXPECTATIONS.words).flat().length} words found: ${Object.keys(EXPECTATIONS.words).join(", ")}` }
}

// C9: the production watcher sees the selected second-directory session finish;
// that watcher and the root plugin are torn down, then the process exits promptly.
export async function eventsAndDisposal(probed, sandbox) {
  const events = probed.probe.filter((entry) => entry.type === "event" && entry.sessionID === probed.main)
  const torn = probed.probe.filter((entry) => entry.type === "dispose")
  const boundary = probed.trace.filter((entry) => entry.type === "boundary")
  const observed = { disposeHook: boundary.some((entry) => entry.via === "hook"), disposedEvent: boundary.some((entry) => entry.via === "event" && entry.directory === sandbox.project) }
  const last = Math.max(...probed.probe.filter((entry) => entry.type === "request").map((entry) => entry.at))
  const exitMs = probed.exited - last
  const targets = probed.probe.filter((entry) => entry.type === "watch-target" && entry.directory === sandbox.project)
  const target = targets.length === 1 ? targets[0] : undefined
  const bound = typeof target?.target?.sessionID === "string" && target.target.sessionID.length > 0 && target.target.sessionID !== probed.main
    && target.target.directory === path.join(sandbox.project, "watch-probe") && target.scope === CAPABILITIES.eventScope
  const seen = bound ? probed.probe.findIndex((entry) => entry.type === "watch-event" && entry.directory === sandbox.project
    && entry.sessionID === target.target.sessionID && (entry.kind === EVENTS.idle || entry.kind === EVENTS.status && entry.status === "idle")
    && (target.scope !== "directory" || entry.eventDirectory === target.target.directory)) : -1
  const closed = probed.probe.filter((entry) => entry.type === "watch-disposed" && entry.directory === sandbox.project)
  const disposed = closed.length === 1 && closed[0].error === null && closed[0].target?.sessionID === target?.target?.sessionID
    && closed[0].target?.directory === target?.target?.directory && seen > probed.probe.indexOf(target)
    && probed.probe.indexOf(closed[0]) > seen && probed.probe.indexOf(torn[0]) > probed.probe.indexOf(closed[0])
  const problems = [...events.length ? [] : ["the event hook saw none of the session's events"], ...torn.length === 1 ? [] : [`onDispose ran ${torn.length} times`],
    ...!bound || seen < 0 || !disposed || probed.probe.some((entry) => entry.type === "watch-error")
      ? ["the production watcher did not bind, observe and dispose its second-directory session"] : [],
    ...Object.entries(observed).filter(([name, value]) => CAPABILITIES[name] !== value).map(([name, value]) => `the runtime ${value ? "delivers" : "does not deliver"} ${name === "disposeHook" ? "the dispose hook" : "the disposed event"}; CAPABILITIES.${name} is ${CAPABILITIES[name]}`),
    ...!Number.isFinite(exitMs) || exitMs < 0 || exitMs > 5000 ? [`the process exited ${exitMs} ms after the last request`] : []]
  return problems.length ? { ok: false, detail: problems.join("; ") } : { ok: true, detail: `watched ${target.target.sessionID} in its second directory; ${events.length} session events; torn down once by the ${observed.disposedEvent ? "disposed event" : "dispose hook"}; exited ${exitMs} ms after the last request` }
}

// C19: the TUI's exit epilogue, quit as a user would in a terminal, names the session.
async function exitEpilogue(run, candidate, base, sandbox, probed) {
  const python = await findPython()
  if (!python) return { ok: false, detail: "needs Python 3 for a terminal; run with --only cli,server" }
  const env = runtimeEnv(base, { cwd: sandbox.project, config: probeConfig({}), projectConfig: false })
  // Asked to quit once the session's first message is on screen: a runtime starting on a busy machine
  // pauses long enough to look settled before it can take a key.
  const result = await run(python, ["-I", fileURLToPath(new URL("./runtime-probe/terminal.py", import.meta.url)), "100", "30", "2", "--until", PROBE_MESSAGE,
    ...sandbox.topology ? ["--topology"] : [], "--", candidate, ...cli.tui({ session: probed.main })],
    { cwd: sandbox.project, env }, { name: "tui-exit", timeout: 150000, anyExit: true, cleanupMs: 5000, terminal: true })
  if (result.code !== 0) return { ok: false, detail: result.stderr.trim().slice(-2000) || `Terminal probe exited ${result.code}` }
  const terminal = JSON.parse(result.stderr.trim().split("\n").at(-1))
  if (terminal.exit !== 0 || terminal.forced || terminal.overflow || terminal.matched === false) return { ok: false, detail: `Terminal probe did not exit cleanly: ${JSON.stringify(terminal)}` }
  // After the TUI leaves the alternate screen, the epilogue is plain lines; the terminal adds carriage returns.
  // 1.19.3 also queries the terminal (XTGETTCAP, kitty graphics) with string sequences around it.
  const plain = result.stdout.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[P_^X][^\x1b]*(?:\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[=>()][0-9A-Za-z]?/g, "").replace(/\r\n/g, "\n").replace(/\r/g, "")
  const at = plain.lastIndexOf(EXPECTATIONS.output.epilogue[0])
  const start = at < 0 ? -1 : plain.lastIndexOf("\n", plain.lastIndexOf("\n", at) - 1) + 1
  const session = start < 0 ? undefined : banner.parse(plain.slice(start))
  if (!session) return { ok: false, detail: at < 0 ? "no exit epilogue was printed" : `the epilogue did not parse: ${JSON.stringify(plain.slice(start, start + 300))}` }
  return session.sessionID === probed.main ? { ok: true, detail: `names ${session.sessionID} ("${session.title}")` } : { ok: false, detail: `names ${session.sessionID}, not ${probed.main}` }
}

async function findPython() {
  const folders = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
  const found = await Promise.all(folders.map((folder) => access(path.join(folder, "python3")).then(() => path.join(folder, "python3"), () => undefined)))
  return found.find(Boolean)
}

// Where `nurelcode runtime verify` keeps its report: beside the registry, by runtime version.
export function reportPath(registry, version) {
  return path.join(path.dirname(registry), "runtime-verify", `${version}.json`)
}

// The TUI probe's plugin entry, and where the runtime draws each slot: on the home screen or beside a
// session (the overlay on both).
const TUI_PROBE = new URL("./runtime-probe/tui-probe.jsx", import.meta.url).href
const SLOT_SCREENS = { home: ["homeLogo", "homeBottom", "homeFooter", "overlay"], session: ["promptRight", "sidebar", "sidebarFooter", "overlay"] }

async function tuiProbe(run, candidate, base, sandbox, probed) {
  const python = await findPython()
  if (!python) throw new Error("needs Python 3 for a terminal; run with --only cli,server")
  const trace = path.join(sandbox.directory, "tui-trace.jsonl")
  const channel = randomUUID()
  const tuiConfig = path.join(sandbox.directory, "tui-probe.json")
  // The runtime's own plugins in the slots NurelCode takes over are off, as NurelCode's TUI config has them.
  await writeFile(tuiConfig, JSON.stringify({ plugin_enabled: REPLACED_TUI_PLUGINS, plugin: [[TUI_PROBE, { trace, session: probed.main, channel, directory: sandbox.project }]] }))
  const env = runtimeEnv(base, { cwd: sandbox.project, config: probeConfig({ plugin: [[PROBE, { role: "channel", provider: "probe", trace, channel }]] }), tuiConfig, projectConfig: false })
  const result = await run(python, ["-I", fileURLToPath(new URL("./runtime-probe/tui-terminal.py", import.meta.url)), "--channel", ...sandbox.topology ? ["--topology"] : [], "--", candidate], { cwd: sandbox.project, env },
    { name: "tui-probe", timeout: 240000, anyExit: true, cleanupMs: 5000, terminal: true })
  // Kept with the sandbox (--keep, or a failed run) as the evidence of what the terminal showed.
  await writeFile(path.join(sandbox.directory, "tui-screens.jsonl"), result.stdout)
  if (result.code !== 0) throw new Error(`The terminal probe exited ${result.code}: ${result.stderr.trim().split("\n").at(-1) ?? ""}`)
  const terminal = JSON.parse(result.stderr.trim().split("\n").at(-1))
  if (terminal.exit !== 0 || terminal.forced || terminal.overflow || terminal.error || terminal.signal) throw new Error(`The terminal probe did not exit cleanly: ${JSON.stringify(terminal)}`)
  const screens = new Map(result.stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line)).map((entry) => [entry.screen, entry]))
  if (!screens.size) throw new Error(`the terminal driver drew nothing: ${result.stderr.trim().split("\n").at(-1) ?? ""}`)
  const recorded = (await readFile(trace, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  return { screens, trace: recorded, main: probed.main, channel, project: sandbox.project }
}

const shows = (screen, text) => Boolean(screen?.lines.some((line) => line.includes(text)))

// C23 consumes neutral evidence from both adapters in the existing TUI run.
// The SDK histories and event payloads are checked at their adapter boundaries.
export function channelContract(tui) {
  const records = (tui.trace ?? []).filter((entry) => entry.type?.startsWith("channel-"))
  const failed = records.filter((entry) => ["channel-inference", "channel-server-error", "channel-ui-error"].includes(entry.type))
  if (failed.length) return { ok: false, detail: failed.map((entry) => entry.detail ?? "the hidden channel started inference").join("; ") }
  const server = records.filter((entry) => entry.type === "channel-server-ready")
  const ui = records.filter((entry) => entry.type === "channel-ui-ready")
  const disposed = records.filter((entry) => entry.type === "channel-ui-disposed")
  if (typeof tui.channel !== "string" || !tui.channel || typeof tui.main !== "string" || !tui.main || server.length !== 1 || ui.length !== 1 || disposed.length !== 1
    || records.some((entry) => entry.nonce !== tui.channel) || ui[0].main !== tui.main || ![server[0].pid, ui[0].pid].every((pid) => Number.isSafeInteger(pid) && pid > 0)
    || records.some((entry) => entry.type.startsWith("channel-server-") ? entry.directory !== tui.project || entry.role !== "channel" || entry.pid !== server[0].pid : entry.pid !== ui[0].pid))
    return { ok: false, detail: "the channel lost its current server/UI identity or listener disposal" }
  const phases = ["ui-send", "server-request", "server-published", "ui-command", "ui-toast", "ui-result"]
  const allowed = ["channel-server-ready", "channel-ui-ready", "channel-ui-disposed", "channel-server-disposed", ...phases.map((phase) => `channel-${phase}`)]
  if (records.some((entry) => !allowed.includes(entry.type))) return { ok: false, detail: "the channel recorded an unknown phase" }
  const sessions = new Set()
  const order = { last: records.indexOf(ui[0]) }
  for (let round = 1; round <= EXPECTATIONS.channel.rounds; round++) {
    const challenge = `${tui.channel}:${round}`
    const own = records.filter((entry) => entry.challenge === challenge)
    const steps = phases.map((phase) => own.filter((entry) => entry.type === `channel-${phase}`))
    if (own.length !== phases.length || steps.some((entries) => entries.length !== 1)) return { ok: false, detail: `channel round ${round} omitted or repeated a phase` }
    const index = steps.map(([entry]) => records.indexOf(entry))
    const result = steps[5][0]
    sessions.add(result.sessionID)
    if (typeof result.sessionID !== "string" || !result.sessionID || result.sessionID === tui.main || steps.slice(1, 3).some(([entry]) => entry.sessionID !== result.sessionID)
      || steps[2][0].accepted !== true || result.refused !== true || result.hiddenMessages !== 0 || result.mainUnchanged !== true || result.routeUnchanged !== true
      || order.last >= index[0] || records.indexOf(server[0]) >= index[1] || index[0] >= index[1] || index[1] >= index[2] || index[2] >= index[5]
      || index.slice(3, 5).some((at) => at <= index[1] || at >= index[5]) || records.indexOf(disposed[0]) <= index[5])
      return { ok: false, detail: `channel round ${round} lost refusal, delivery, order or transcript isolation` }
    order.last = index[5]
  }
  if (sessions.size !== 1 || records.some((entry) => entry.challenge !== undefined && !Array.from({ length: EXPECTATIONS.channel.rounds }, (_, index) => `${tui.channel}:${index + 1}`).includes(entry.challenge))
    || !shows(tui.screens?.get("home"), "PROBE-CHANNEL-DONE")) return { ok: false, detail: "the channel changed hidden sessions or never finished on screen" }
  return { ok: true, detail: "2 hidden requests refused; command and toast delivered; main/history/route unchanged, no inference; listeners disposed" }
}

// C14: every member of the TUI API the adapter uses under the profile it chose for the candidate.
export function apiMembers(tui) {
  const api = tui.trace.find((entry) => entry.type === "api")
  if (!api) return { ok: false, detail: "the TUI probe never loaded" }
  if (api.missing.length) return { ok: false, detail: `the ${api.profile} profile's TUI API lacks ${api.missing.join(", ")}` }
  return { ok: true, detail: `${TUI_EXPECTATIONS.members(TUI_PROFILES[api.profile]).length} members of the ${api.profile} profile (runtime ${api.version ?? "of unknown version"})` }
}

const TUI_MEASURES = {
  C23: channelContract,
  C14: apiMembers,
  // C15: a marker in every slot NurelCode draws in, each on the screen the runtime draws it on.
  C15(probed) {
    const missing = Object.entries(SLOT_SCREENS).flatMap(([name, slots]) => slots.filter((slot) => !shows(probed.screens.get(name), `PROBE-SLOT-${slot}`)).map((slot) => `${slot} (${name})`))
    const unchecked = Object.keys(TUI_EXPECTATIONS.slots).filter((slot) => !Object.values(SLOT_SCREENS).flat().includes(slot))
    const problems = [...missing.length ? [`not drawn: ${missing.join(", ")}`] : [], ...unchecked.length ? [`no screen checks ${unchecked.join(", ")}`] : []]
    return problems.length ? { ok: false, detail: problems.join("; ") } : { ok: true, detail: `${Object.keys(TUI_EXPECTATIONS.slots).length} slots drawn on the home screen and beside the session` }
  },
  // C16: a slash command runs, a hidden command runs from its key, and the palette lists the one and not the other.
  // /update is NurelCode's (UPDATE_COMMAND), under the runtime's own update command's name: the palette offers
  // NurelCode's and never the runtime's, and /update runs NurelCode's.
  C16(probed) {
    const key = probed.trace.find((entry) => entry.type === "key")
    const palette = probed.screens.get("palette")
    const update = [probed.screens.get("palette-update"), probed.screens.get("slash-update")]
    const problems = [...probed.trace.some((entry) => entry.type === "slash") ? [] : ["/probe-session did not run"], ...key ? [] : ["the probe key did not run its command"],
      ...shows(palette, "NurelCode probe") ? [] : ["the palette does not list the probe command"], ...shows(palette, "Hidden probe") ? ["the palette lists a hidden command"] : [],
      ...update.some((screen) => !screen) ? ["the update search was not drawn"] : [], ...shows(update[0], "Update OpenCode") ? ["the palette offers the runtime's own update"] : [],
      ...shows(update[0], UPDATE_COMMAND.title) ? [] : [`the palette does not offer ${UPDATE_COMMAND.title}`], ...shows(update[1], "/update") ? [] : ["the slash list does not offer /update"],
      ...probed.trace.some((entry) => entry.type === "update") ? [] : ["/update did not run NurelCode's update"]]
    return problems.length ? { ok: false, detail: problems.join("; ") } : { ok: true, detail: `/probe-session ran; ${key.printed} ran a hidden command the palette does not list; /update is NurelCode's` }
  },
  // C17: each dialog size spans the runtime's width for it, capped at the terminal's width less 2.
  C17(probed) {
    const measured = [160, 80].flatMap((columns) => Object.entries(TUI_EXPECTATIONS.dialogWidth).map(([size, width]) => {
      const lines = probed.screens.get(`dialog-${size}-${columns}`)?.lines ?? []
      const row = lines.findIndex((line) => line.includes(`PROBE-DIALOG-${size}`))
      const ruler = row < 0 ? 0 : Math.max(0, ...(lines[row + 1]?.match(/=+/g) ?? []).map((run) => run.length))
      return { label: `${size} at ${columns}`, ruler, expected: Math.min(width, columns - 2) }
    }))
    const wrong = measured.filter((item) => item.ruler !== item.expected)
    return wrong.length ? { ok: false, detail: wrong.map((item) => `${item.label} columns: ${item.ruler || "not drawn"}, not ${item.expected}`).join("; ") }
      : { ok: true, detail: measured.map((item) => `${item.label}: ${item.ruler}`).join(", ") }
  },
  // C18: a view holding the keys gets Home, End and Enter; the chat behind it keeps its draft unsent.
  C18(probed) {
    const got = probed.trace.filter((entry) => entry.type === "overlay-key").map((entry) => entry.name)
    const open = probed.trace.find((entry) => entry.type === "overlay" && entry.phase === "open")
    const closed = probed.trace.find((entry) => entry.type === "overlay" && entry.phase === "closed")
    if (!open) return { ok: false, detail: "the overlay never opened" }
    const problems = [...["home", "end", "return"].filter((name) => !got.includes(name)).map((name) => `the overlay never got ${name}`),
      ...!closed ? ["the overlay never closed"] : [], ...closed && closed.messages !== open.messages ? ["Enter reached the chat and sent a message"] : [],
      ...closed && closed.draft !== "draft" ? [`the chat's draft is ${JSON.stringify(closed.draft)} after the overlay, not "draft"`] : []]
    return problems.length ? { ok: false, detail: problems.join("; ") } : { ok: true, detail: `the overlay got ${got.join(", ")}; the chat kept its draft` }
  },
  // C20: a value stored in the runtime reads back, a theme installs and is chosen, and the route names the session on screen.
  C20(probed) {
    const state = probed.trace.find((entry) => entry.type === "state")
    if (!state) return { ok: false, detail: "the TUI probe never loaded" }
    const routed = probed.trace.some((entry) => entry.type === "route" && entry.name === "session" && entry.sessionID === probed.main)
    const problems = [...state.kv === "back" ? [] : ["a stored value did not read back"], ...state.theme.error ? [`theme install: ${state.theme.error}`] : [],
      ...state.theme.has && state.theme.set && state.theme.selected === "nurelcode" ? [] : [`the installed theme ${state.theme.has ? "was not chosen" : "is missing"}`],
      ...routed ? [] : ["the route never named the session on screen"]]
    return problems.length ? { ok: false, detail: problems.join("; ") } : { ok: true, detail: `a stored value read back; theme nurelcode installed and chosen; the route names ${probed.main}` }
  },
}
