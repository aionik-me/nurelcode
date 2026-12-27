import { spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, writeSync } from "node:fs"
import { mkdir, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import timers from "node:timers/promises"
import { isDeepStrictEqual } from "node:util"
import { engineGeneration } from "../version.js"
import { LAUNCHER_VARIABLE, RELAUNCH_VARIABLE } from "../../signals.js"
import { STARTUP_VARIABLE, pluginName } from "../../startup.js"
import { nurelFolders, xdgFolders } from "../../folders.js"
import { messageID, partID } from "./parts.js"
import { directoryStates } from "./sessions.js"
import { releaseWhenRead, timeBound, withTimeout } from "../../timeout-signal.js"

export { messageID, partID } from "./parts.js"
export { projectGit } from "./git.js"
export { instanceIdle, sessionInfo, sessionStates, summarizeSession } from "./sessions.js"
export { STORE_COLUMNS, compactStore, missingColumns, runtimeMigrations, snapshotStore, storedMigrations, storedPages, storedSession, storedSessions, storedTree } from "./store.js"

// The runtime NurelCode runs on, and every name of it that NurelCode's processes, CLI calls
// and provider options use. Callers use this module's vocabulary instead of the runtime's, so
// a runtime upgrade changes this generation and its TUI adapter, not their callers
// (docs/superpowers/specs/2026-10-16-runtime-adapter-and-conformance.md). A library, not a
// plugin: it is never listed as a plugin, so it may export many names.

// The npm packages of each runtime generation (major version): the runtime (its launcher), its
// plugin API and SDK, which come at the runtime's own version, and the prefix of the package holding
// this platform's binary (prefix-platform-arch). `nurelcode runtime verify` checks a candidate with
// its own generation's packages; 2 renamed every one of them.
export const GENERATIONS = {
  1: { package: "opencode-ai", pluginPackage: "@opencode-ai/plugin", sdkPackage: "@opencode-ai/sdk", platformPackage: "opencode" },
  2: { package: "@opencode/cli", pluginPackage: "@opencode/plugin", sdkPackage: "@opencode/sdk", platformPackage: "@opencode/cli" },
}

// A version as the runtime prints it ("1.19.4"; 2 prints "opencode v2.1.3"): the version alone,
// its major and its minor number.
const VERSION_PATTERN = /(?:^|\s)v?((\d+)\.(\d+)\.\d+\S*)/

/**
 * The packages of the generation `version` belongs to: the newest generation at or below its major
 * version, the pinned runtime's when its version is unreadable.
 * @param {string | undefined} version
 */
export function runtimePackages(version) {
  const major = engineGeneration(version, engineGeneration(RUNTIME.version))
  return GENERATIONS[Object.keys(GENERATIONS).findLast((key) => Number(key) <= major) ?? 1]
}

// The runtime setup installs (with its plugin API and SDK at the same version), launches keep the
// private runtime at and tests run on by default, and the names NurelCode finds it by. Another
// version runs only when named explicitly. An installer-managed runtime can update itself when run
// directly. `projectFolder` is the folder the runtime reads and keeps inside a project, at any level
// from the project up to its repository's top: its project config, agents, commands, plugins (whose
// packages it installs there), themes, and the plans its plan agent writes (measured on 1.19.4).
export const RUNTIME = { version: "1.19.4", package: GENERATIONS[1].package, pluginPackage: GENERATIONS[1].pluginPackage, sdkPackage: GENERATIONS[1].sdkPackage, binary: "opencode", projectFolder: ".opencode" }

// The ripgrep the pinned runtime's file search (its glob and grep tools) runs, measured on 1.19.4:
// rg on PATH, else `folder`/`binary` in its cache folder (runtimeFolders' cache), else it downloads
// `release`'s archive for this platform into that folder on first use, verifying nothing, and the
// tool fails while the download does (offline, or stalled). Setup places the same build there
// (src/ripgrep.js). Each archive is ripgrep-VERSION-TARGET.tar.gz holding ripgrep-VERSION-TARGET/rg,
// by `${process.arch}-${process.platform}` as the runtime names platforms: `archive` is the sha256
// of the official release archive (as the release publishes it beside each one) and `binary` that
// of the rg inside it.
export const RIPGREP = Object.freeze({
  version: "15.1.0", folder: "bin", binary: "rg", release: "https://github.com/BurntSushi/ripgrep/releases/download/15.1.0",
  archives: Object.freeze({
    "arm64-darwin": Object.freeze({ target: "aarch64-apple-darwin",
      archive: "378e973289176ca0c6054054ee7f631a065874a352bf43f0fa60ef079b6ba715", binary: "4fdf1d8365af224bc70e3c1490d8461d859c37cc70e739a11e987af0215f3e94" }),
    "x64-darwin": Object.freeze({ target: "x86_64-apple-darwin",
      archive: "64811cb24e77cac3057d6c40b63ac9becf9082eedd54ca411b475b755d334882", binary: "3bafa7e6ee51ba3ac4ed065883484a309be09b26ea6dad561ae4049bfe049c50" }),
    "x64-linux": Object.freeze({ target: "x86_64-unknown-linux-musl",
      archive: "1c9297be4a084eea7ecaedf93eb03d058d6faae29bbc57ecdaf5063921491599", binary: "ebeaf56f8a25e102e9419933423738b3a2a613a444fd749d695e15eba53f71f2" }),
    "arm64-linux": Object.freeze({ target: "aarch64-unknown-linux-gnu",
      archive: "2b661c6ef508e902f388e9098d9c4c5aca72c87b55922d94abdba830b4dc885e", binary: "968cabe8efed72fd8fd482cb76b6084fcb695fc5293af7fb62296b02f487fb69" }),
  }),
})

/**
 * Whether a project path (slash-separated, or one entry's name) is the runtime's own project folder
 * (RUNTIME.projectFolder) or inside one, at any depth, named in any case as a case-insensitive disk
 * finds it. That folder is the runtime's state, never the project's content, so nothing NurelCode
 * lists of a project shows it: Files, its search, the Changes view and file links.
 * @param {string} relative
 */
export function runtimeOwned(relative) {
  return relative.split("/").some((part) => part.normalize("NFC").toLowerCase() === RUNTIME.projectFolder)
}

// What each runtime NurelCode knows does where callers must branch, by the minor version it was
// measured on (`nurelcode runtime verify` checks a candidate against its profile). A runtime gets
// the profile of the newest minor version at or below its own; callers read the active profile
// through CAPABILITIES and the functions below, never a version string.
// - eventScope: "global", a plugin's event hook sees every Instance's events; "directory", only
//   its own Instance's, so cross-directory observation needs the SDK global stream.
// - runErrorExit: `run` exits 1 after a session error, not 0 with only an `error` event.
// - hookErrors: "stderr", `run` prints the message of a hook that throws; "hidden", it does not.
// - providerTimeouts: "request", a provider's `timeout` bounds the whole request; "phases", the
//   runtime also bounds the wait for headers and between chunks (headerTimeout and chunkTimeout,
//   5 minutes each unless set).
// - sessionHeaders: the session identifiers the runtime adds to every provider request, and
//   sessionHeader the one that names the requesting session.
// - disposeHook: the runtime calls a plugin's `dispose` hook when its Instance is disposed.
// - disposedEvent: it tells a plugin's event hook instead, with `server.instance.disposed`.
// - toolMetadata: a custom tool's string result "replaced" the metadata it set with
//   context.metadata(), or "merged" with it.
// - sortsTools: a request lists its tools sorted by name, not in registration order.
// - compactionInput: a summary request carries the history as "structured" messages ending in the
//   summary prompt, or "serialized" into one text with no system prompt and no tools.
// - pooledPostRetry: a reused HTTP connection can silently resend a POST after a disconnect;
//   inference must use keepalive: false on that backend to avoid duplicate model work.
// - shareVariable: the runtime reads OPENCODE_DISABLE_SHARE (config `share` covers it everywhere).
// - fastBoot: its terminal UI draws before the runtime has answered its first requests when
//   OPENCODE_FAST_BOOT is set (FAST_BOOT_VARIABLE); otherwise the screen stays empty until it has.
// - resizesImages: the runtime shrinks an attached image before any plugin sees it, unless the
//   configuration turns that off (attachmentConfig).
// - runThinking: the run command takes --thinking, which puts the model's reasoning in its output
//   (--format json events included); without it the output leaves reasoning out.
// - continueOnDeny: the configuration's experimental.continue_loop_on_deny keeps a turn going after a
//   permission ask is rejected (the run command rejects every ask), with the rejection as the tool's result.
const PROFILES = {
  "1.19": {
    eventScope: "directory", runErrorExit: true, hookErrors: "hidden", providerTimeouts: "phases",
    sessionHeaders: ["x-session-affinity", "x-parent-session-id", "x-session-id", "x-opencode-session-id", "x-opencode-parent-session-id"], sessionHeader: "x-session-affinity",
    disposeHook: true, disposedEvent: false, toolMetadata: "replaced", sortsTools: true, compactionInput: "serialized", shareVariable: false, pooledPostRetry: false,
    fastBoot: true, resizesImages: true, continueOnDeny: true, runThinking: true,
    // A tool's output shows whole up to this many bytes (and 2000 lines); past it the model gets
    // only its head and the rest goes to a file.
    toolOutputBytes: 51200,
  },
}

// A runtime process tells the plugins it loads its version in this variable (see runtimeEnv).
export const VERSION_VARIABLE = "NUREL_RUNTIME_VERSION"
// The file where plugins note a refused turn whose message the runtime hides (see hooks()), for
// the launcher to show.
export const FAILURES_VARIABLE = "NUREL_RUNTIME_FAILURES"

// The exact versions NurelCode was measured on. The harness matches strings any release can change
// (the summary template and merge rules, the serialized history's entry labels, the environment block,
// the queued-message wrapper), and a change there falls back silently: so another patch of a profile's
// minor version is not known either. test/runtime-canary.test.js checks those strings on a runtime.
const MEASURED = [RUNTIME.version]

/**
 * The profile for a runtime version as the runtime prints it: { profile, version, known, newer },
 * where version is the version alone ("opencode v2.1.3" is 2.1.3). `known` when NurelCode was
 * measured on that very version (MEASURED); `newer` when it is newer than every profile, and runs
 * with the latest. An unreadable version runs with the pinned runtime's profile.
 * @param {string | undefined} version
 */
export function runtimeProfile(version) {
  const parsed = VERSION_PATTERN.exec(version ?? "")
  const pinned = minorOf(RUNTIME.version)
  if (!parsed) return { profile: pinned, version: undefined, known: false, newer: false }
  const own = `${parsed[2]}.${parsed[3]}`
  const names = Object.keys(PROFILES).sort(compareMinor)
  const profile = names.findLast((name) => compareMinor(name, own) <= 0) ?? names[0]
  return { profile, version: parsed[1], known: profile === own && MEASURED.includes(parsed[1]), newer: compareMinor(own, names.at(-1)) > 0 }
}

// Runtime 1.4.3 forwards original image bytes. Keep that contract on a runtime that would
// otherwise resize them before native hooks run (resizesImages), whatever its patch version.
// Provider context/image guards still decide whether the original input fits.
export function attachmentConfig() {
  return CAPABILITIES.resizesImages ? { attachment: { image: {
    auto_resize: false, max_width: Number.MAX_SAFE_INTEGER, max_height: Number.MAX_SAFE_INTEGER, max_base64_bytes: Number.MAX_SAFE_INTEGER,
  } } } : {}
}

/**
 * The runtime's own tools in an agent's requests, for its model's upstream id (as 1.19 lists them):
 * a GPT-5 family model edits with apply_patch instead of edit and write. The runtime adds task
 * while the agent's permission allows a subagent; MCP servers' and plugins' tools come on top.
 * `nurelcode runtime verify` (C24) checks that every one main's prompt names reaches its requests.
 * @param {string | undefined} modelID
 */
export function runtimeTools(modelID = "") {
  const patch = modelID.includes("gpt-") && !modelID.includes("oss") && !modelID.includes("gpt-4")
  return ["read", ...patch ? ["apply_patch"] : ["edit", "write"], SHELL_TOOL, "grep", "glob", "webfetch", PLAN_TOOL, "skill"]
}

// The runtime's tool that starts a subagent, which main's prompt names as "the task tool".
export const SUBAGENT_TOOL = "task"
export const READ_TOOL = "read"
export const SHELL_TOOL = "bash"
export const PLAN_TOOL = "todowrite"
export const INSPECTION_TOOLS = Object.freeze([READ_TOOL, "glob", "grep", "list"])
export const FILE_EDIT_TOOLS = Object.freeze(["edit", "write", "apply_patch"])

// The runtime's Bash description names its own temporary folder as pre-approved for work outside the
// workspace. An agent NurelCode gives another place has that sentence replaced by `sentence`; another
// tool's description, or one without it (another runtime version), stays as it is.
const TEMPORARY_FOLDER = /Use `[^`]+` for temporary work outside the workspace\. This directory has already been created, already exists, and is pre-approved for external directory access\./
export function bashTemporaryFolder(toolID, description, sentence) {
  return toolID === "bash" ? description.replace(TEMPORARY_FOLDER, sentence) : description
}

// The skill the runtime builds in, for configuring the runtime itself. No NurelCode agent loads it:
// listed, it puts the runtime's name and its configuration files in an agent's prompt.
export const RUNTIME_SKILL = "customize-opencode"
// The runtime's tool for loading a skill, and the folder names it reads skills from under each
// place it looks (the project's, its own configuration folder's, other harnesses').
export const SKILL_TOOL = "skill"
export const SKILL_FOLDERS = ["skill", "skills"]

// The behaviours callers branch on: the active profile's fields, plus `profile`, and `version` once
// the runtime's version is known (useRuntime). Inside a runtime process it is that runtime's from
// the start. Changed in place, so a caller always reads the active profile.
export const CAPABILITIES = {}

// Every runtime process starts with these: nothing is shared, updated, fetched or installed
// behind the user's back. Follows the active profile.
export const PRIVATE_ENV = {}

/**
 * Makes `version`'s profile the active one: CAPABILITIES, PRIVATE_ENV and EXPECTATIONS follow it,
 * and runtime processes started from here are told the version. Returns runtimeProfile(version).
 * The launcher calls it once it has read the runtime's version; undefined goes back to the
 * pinned runtime's profile with no version known.
 * @param {string | undefined} version
 */
export function useRuntime(version) {
  const selected = runtimeProfile(version)
  for (const key of Object.keys(CAPABILITIES)) delete CAPABILITIES[key]
  Object.assign(CAPABILITIES, structuredClone(PROFILES[selected.profile]), { profile: selected.profile, version: selected.version })
  for (const key of Object.keys(PRIVATE_ENV)) delete PRIVATE_ENV[key]
  Object.assign(PRIVATE_ENV, {
    OPENCODE_AUTO_SHARE: "false",
    ...(CAPABILITIES.shareVariable ? { OPENCODE_DISABLE_SHARE: "true" } : {}),
    OPENCODE_DISABLE_AUTOUPDATE: "true",
    OPENCODE_ALWAYS_NOTIFY_UPDATE: "false",
    OPENCODE_DISABLE_MODELS_FETCH: "true",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
    OPENCODE_DISABLE_LSP_DOWNLOAD: "true",
    OPENCODE_DISABLE_EMBEDDED_WEB_UI: "true",
  })
  return selected
}

function minorOf(version) {
  return version.split(".").slice(0, 2).join(".")
}

function compareMinor(a, b) {
  const [left, right] = [a, b].map((value) => value.split(".").map(Number))
  return left[0] - right[0] || left[1] - right[1]
}

// Inside a runtime process (where plugins run), the runtime's own version: the process that started
// it names it in VERSION_VARIABLE, else the runtime is asked once. Elsewhere undefined, until the
// launcher reads the version of the runtime it starts.
function startingVersion() {
  if (path.basename(process.execPath, ".exe") !== RUNTIME.binary) return undefined
  if (process.env[VERSION_VARIABLE]) return process.env[VERSION_VARIABLE]
  const printed = spawnSync(process.execPath, cli.version(), { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"] }).stdout ?? ""
  const version = printed.match(/\d+\.\d+\.\d+\S*/)?.[0]
  // Whatever this process starts (another runtime process) is told too.
  if (version) process.env[VERSION_VARIABLE] = version
  return version
}

// The variable behind each runtime setting a user may also set in their own environment, by
// NurelCode name, for messages that name it. Each switch disables its feature when set to
// "true" or "1".
export const SETTING_VARIABLES = { tuiConfig: "OPENCODE_TUI_CONFIG", projectConfig: "OPENCODE_DISABLE_PROJECT_CONFIG", externalSkills: "OPENCODE_DISABLE_EXTERNAL_SKILLS", terminalTitle: "OPENCODE_DISABLE_TERMINAL_TITLE" }
// Set, the terminal UI of a runtime with the fastBoot capability draws at once (see PROFILES).
const FAST_BOOT_VARIABLE = "OPENCODE_FAST_BOOT"
const SWITCHES = ["projectConfig", "externalSkills", "terminalTitle"]
// A project's own runtime configuration file, which the projectConfig switch turns off.
export const PROJECT_CONFIG_FILE = "opencode.json"

// The runtime keeps its sessions in one SQLite file in its data folder, which every runtime on the
// machine finds there by default: a stock runtime of another version, and a newer major version that
// migrates the file in place, one way, so that NurelCode's runtime could no longer open its own
// sessions. NurelCode's runtime keeps its sessions in NurelCode's data folder instead, named in this
// variable (read since 1.4), at the same place whether or not the rest of the runtime's data folder
// is NurelCode's own yet (runtimeFolders).
const DATABASE_VARIABLE = "OPENCODE_DB"

// The runtime's variables in its own environment that name the user's session database, NurelCode's
// configuration for it (which may carry provider settings) and its server's login: a command the
// runtime runs inherits its environment, and a runtime that command starts (npx opencode-ai@latest)
// would open, and migrate, the live database, and could reach the server. Commands run without them.
export const RUNTIME_PRIVATE_VARIABLES = Object.freeze([DATABASE_VARIABLE, "OPENCODE_CONFIG_CONTENT", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR",
  "OPENCODE_SERVER_USERNAME", "OPENCODE_SERVER_PASSWORD", SETTING_VARIABLES.tuiConfig])

/** The session database the runtime this process runs in (or was started with `env`) opened: the one its launch named, else runtimeDatabase's active one. */
export function servedDatabase(env) {
  return env[DATABASE_VARIABLE] || runtimeDatabase(env)?.active
}

/**
 * The runtime's session database for a process started with `env`: { shared, own, active }. `own` is
 * NurelCode's and `shared` the file every runtime opens by default; `active` is own once it exists or
 * when there is no shared one to bring along (a new install), else shared until a launch copies it
 * (moveRuntimeDatabase in src/runtime.js). Undefined when `env` names no home.
 * @param {Record<string, string | undefined>} env
 */
export function runtimeDatabase(env) {
  if (!env.HOME) return undefined
  const shared = path.join(xdgFolders(env).data, "opencode", "opencode.db")
  const own = path.join(nurelFolders(env).data, "runtime", "opencode.db")
  return { shared, own, active: existsSync(own) || !existsSync(shared) ? own : shared }
}

// The runtime remembers in its state folder (XDG_STATE_HOME/opencode) the models picked last with
// their variants, its terminal UI's stored settings, prompt history, pinned sessions and its locks.
// It reads its global configuration from its config folder (XDG_CONFIG_HOME/opencode): the files
// below, AGENTS.md, and the agents, commands, plugins and themes in its folders. It keeps its log,
// snapshots (undo), saved tool output and stored logins in its data folder (XDG_DATA_HOME/opencode),
// and the tools and packages it downloads in its cache folder (XDG_CACHE_HOME/opencode). Every
// runtime on the machine shares all four, so a stock runtime's providers, agents, permissions and MCP
// servers reached NurelCode's sessions, NurelCode's model picks reached the stock runtime's, and the
// tool output NurelCode's sessions saved was named under a folder of another program. NurelCode's
// runtime keeps folders of its own instead (runtimeEnv's ownFolders). The runtime has no switch for
// any (OPENCODE_CONFIG_DIR adds a folder and still reads the global files), so the four variables
// move them; the runtime reads them once, as it starts (measured on 1.19.4). Only the few commands it
// runs before NurelCode's plugins load (git, finding the project) see NurelCode's folders.
const FOLDER_VARIABLES = ["XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]
// The user's own values of FOLDER_VARIABLES (null where unset), for restoreUserFolders.
const USER_FOLDERS_VARIABLE = "NUREL_USER_FOLDERS"
// The runtime's files in those folders that NurelCode reads: the models it remembers and its terminal
// UI's stored settings (state); its global configuration files, folders and instructions (config);
// the one log it appends to (data).
export const RUNTIME_FILES = {
  prompts: ["prompt-history.jsonl", "prompt-stash.jsonl"],
  models: "model.json", settings: "kv.json", themes: "themes", instructions: "AGENTS.md", log: path.join("log", "opencode.log"),
  config: ["config.json", "opencode.json", "opencode.jsonc"], tuiConfig: ["tui.json", "tui.jsonc"],
  folders: ["agent", "agents", "command", "commands", "mode", "modes", "plugin", "plugins"],
}

// This generation moves its undo snapshots, stored session data, saved tool output, cloned repos
// and plans, and its cached tools and packages. Logins are copied so a stock runtime keeps them;
// worktrees stay where git names them by absolute path. Its log starts afresh, and its database is
// copied separately. The harness owns migration and recovery; these opaque names belong here.
export const RUNTIME_STORAGE = Object.freeze({
  moveData: Object.freeze(["snapshot", "storage", "tool-output", "repos", "plans"]),
  moveCache: Object.freeze(["bin", "packages"]),
  copyData: Object.freeze(["auth.json", "mcp-auth.json"]),
  // Suffixes relative to runtimeDatabase's paths; the main file is published last by the copier.
  databaseFiles: Object.freeze(["", "-wal", "-shm"]),
  // The pinned SQLite service keeps its database and write-ahead log open until shutdown. Native
  // admission must verify that lifetime; it does not cover a process spawned before it opens them.
  busyDatabaseFiles: Object.freeze(["", "-wal"]),
})
// The terminal UI's stored settings a first launch on NurelCode's own state folder brings along from
// the shared one: how the UI looks and what it shows, and NurelCode's own (nurel.*). Never a model.
export const DISPLAY_SETTINGS = ["theme", "theme_mode", "theme_mode_lock", "sidebar", "thinking_mode", "thinking_visibility",
  "tool_details_visibility", "assistant_metadata_visibility", "generic_tool_output_visibility", "timestamps", "scrollbar_visible",
  "diff_wrap_mode", "animations_enabled", "tips_hidden", "paste_summary_enabled", "terminal_title_enabled", "dismissed_getting_started"]
// Of those, the ones that say how the person likes a chat laid out, which follow them to a terminal
// UI they attach on another machine (nurelcode remote, src/runtime-folders.js attachedState).
export const LOOK_SETTINGS = ["sidebar", "tool_details_visibility", "thinking_visibility", "assistant_metadata_visibility",
  "generic_tool_output_visibility", "timestamps", "scrollbar_visible", "diff_wrap_mode", "animations_enabled"]
// A temporary panel override is marked beside the stored setting. An explicit arriving choice
// replaces that override even when its value equals the temporary one (runtime-folders attachedState).
export const LOOK_MARKERS = { sidebar: "nurel.sidebar_aside" }

/**
 * The runtime's folders for a process started with `env`: { state, config, data, cache }, each
 * { shared, own }. `shared` is the one every runtime on the machine uses by default, `own` NurelCode's
 * (runtimeEnv's ownFolders). Data and cache also say which one NurelCode's runtime uses, `active`:
 * the shared ones hold what a session needs again (its undo snapshots, its logins), so the runtime
 * moves to its own ones together, once a launch has moved that there (moveRuntimeData in
 * src/runtime.js) or when there is nothing to bring along (a new install); until then it keeps the
 * shared ones, never an empty data folder. Undefined when `env` names no home.
 * @param {Record<string, string | undefined>} env
 */
export function runtimeFolders(env) {
  if (!env.HOME) return undefined
  const bases = xdgFolders(env)
  const own = nurelFolders(env)
  const folder = (kind) => ({ shared: path.join(bases[kind], "opencode"), own: path.join(own[kind], "runtime", "opencode") })
  const moved = existsSync(folder("data").own) || !existsSync(folder("data").shared)
  const active = (kind) => ({ ...folder(kind), active: folder(kind)[moved ? "own" : "shared"] })
  return { state: folder("state"), config: folder("config"), data: active("data"), cache: active("cache") }
}

/**
 * Inside a runtime process started on its own folders, gives `env` the user's own XDG folders back.
 * The runtime has read its folders by the time NurelCode's first module loads in it, so everything
 * after gets the user's: NurelCode's own code (its keys under ~/.config/nurelcode, its slot leases
 * and logs under ~/.local/state/nurelcode) and every command, MCP server, language server and
 * formatter the runtime starts from then on. Elsewhere it changes nothing.
 * @param {Record<string, string | undefined>} env
 */
export function restoreUserFolders(env) {
  const saved = env[USER_FOLDERS_VARIABLE]
  if (saved === undefined) return
  delete env[USER_FOLDERS_VARIABLE]
  const user = (() => {
    try { return JSON.parse(saved) } catch { return undefined }
  })()
  for (const name of FOLDER_VARIABLES) {
    if (typeof user?.[name] === "string") env[name] = user[name]
    else delete env[name]
  }
}

// The environment of a shell the user opens in NurelCode's terminal: their own, without the
// runtime's variables and NurelCode's launch markers (a runtime started in that shell must not take
// this one's config), with what terminal programs read.
export function shellEnvironment(env = process.env) {
  return { ...Object.fromEntries(Object.entries(env).filter(([key]) => !/^(?:OPENCODE|NUREL)_/.test(key))), TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "NurelCode" }
}

/**
 * Text the runtime wrote (its error output, a message of its own) as NurelCode shows it: the runtime's
 * product name, as a word of prose, becomes "the runtime" ("The runtime" opening a sentence). A token
 * holding it beside / \ . - _ @ : or a quote (a path, a file name, an OPENCODE_ variable, a package,
 * a command) stays byte for byte: the user may have to act on it, and it may be a folder of theirs.
 */
export function runtimeText(text) {
  return String(text).replace(/(?<![\w/\\.@:'"`-])(?:the\s+)?opencode(?![\w/\\@:'"`-]|\.(?!\s|$))/gi,
    (_word, offset, whole) => /(?:^|[.!?]\s+|\n\s*)$/.test(whole.slice(0, offset)) ? "The runtime" : "the runtime")
}

// The runtime's exit epilogue, written as one string after the TUI is disposed: four logo
// rows, a blank line, the session's title and the command that continues it.
const EPILOGUE = { logo: "█▀▀█ █▀▀█ █▀▀█ █▀▀▄", resume: "opencode -s " }

// The runtime's Bash tool stops a command after this many milliseconds (its default 120000),
// read from the runtime's own setting.
const BASH_TIMEOUT_VARIABLE = "OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS"
// A value that is not a whole number of milliseconds a timer can hold (negative, over 2^31-1) is the default:
// a machine slot is held for it, and one shorter than the command would free the slot while it runs.
export const bashTimeoutMs = (env = process.env) => {
  const value = Number(env[BASH_TIMEOUT_VARIABLE])
  return Number.isSafeInteger(value) && value > 0 && value <= 2147483647 ? value : 120000
}

// The runtime's key for each plugin hook, by NurelCode's name for it (see hooks()).
const HOOK_KEYS = {
  configure: "config", tools: "tool", beforeTool: "tool.execute.before", afterTool: "tool.execute.after",
  userMessage: "chat.message", sampling: "chat.params", headers: "chat.headers",
  rewriteHistory: "experimental.chat.messages.transform", rewriteSystem: "experimental.chat.system.transform", onEvent: "event",
  // The environment of a command the runtime runs: an agent's Bash call (with its session and
  // call), a server terminal's shell and a prompt's shell command; input { cwd, sessionID?, callID? }.
  shellEnv: "shell.env",
  // A tool's definition as the Instance's requests carry it, once per tool list the runtime builds:
  // input { toolID }, output { description, parameters }.
  describeTool: "tool.definition",
  // Whether the runtime continues a turn it compacted by itself with a synthetic message of its own
  // (1.19's hook; a runtime without it always continues): input { sessionID, agent, message,
  // overflow }, output { enabled }.
  compactionContinue: "experimental.compaction.autocontinue",
  // The runtime is about to summarize a session: input { sessionID }, output { context, prompt }. Its
  // next messages transform for that session is the summary's head, the history without the compaction
  // marker (1.19 runs the two back to back).
  compacting: "experimental.session.compacting",
}
export const EVENTS = { disposed: "server.instance.disposed", connected: "connected", created: "created", updated: "updated", deleted: "deleted", idle: "idle", status: "status", error: "error", messageUpdated: "messageUpdated", partUpdated: "partUpdated" }

// Events used outside the session watcher: command delivery and permission/file observers.
// Their current payloads remain native; owning the spellings here precedes the neutral codec.
export const EVENT_TYPES = { command: "tui.command.execute", permissionAsked: "permission.asked", permissionUpdated: "permission.updated",
  fileEdited: "file.edited", fileUpdated: "file.watcher.updated" }

// The runtime's route that rewrites one stored message part.
const PART_ROUTE = "/session/{sessionID}/message/{messageID}/part/{partID}"
// The runtime's route that answers a permission ask, whose rejection can carry the agent a reason.
const PERMISSION_REPLY_ROUTE = "/permission/{requestID}/reply"

const SESSION_EVENTS = {
  "server.connected": EVENTS.connected,
  "session.created": EVENTS.created,
  "session.updated": EVENTS.updated,
  "session.deleted": EVENTS.deleted,
  "session.idle": EVENTS.idle,
  "session.status": EVENTS.status,
  "session.error": EVENTS.error,
  "message.updated": EVENTS.messageUpdated,
  "message.part.updated": EVENTS.partUpdated,
}

// Plugin hooks, TUI subscriptions and the global stream carry different envelopes.
// Session events name their session in info.id; message events use info.sessionID.
export function event(raw) {
  const value = raw?.event ?? raw?.payload ?? raw
  if (typeof value?.type !== "string" || !Object.hasOwn(SESSION_EVENTS, value.type)) return undefined
  const kind = SESSION_EVENTS[value?.type]
  const properties = value.properties ?? {}
  return { kind, sessionID: properties.sessionID ?? properties.part?.sessionID
    ?? (value.type.startsWith("session.") ? properties.info?.id : properties.info?.sessionID),
    parentID: properties.info?.parentID, info: properties.info, part: properties.part,
    status: properties.status, error: properties.error, directory: raw?.directory, raw: value }
}

// A pinned-runtime watcher reuses the host bus. When hooks become directory-scoped,
// one global stream sees the selected sessions across worktrees. The selector is read
// for each relevant event, so newly bound sessions and a changed screen take effect.
// options.eventScope is an injected contract seam; production uses CAPABILITIES.
// A caller with a bus of its own (options.subscribe, the terminal UI's) is fed by that bus alone:
// a global stream beside it carries every token of every agent into the caller's thread, about 8%
// of a core with four coders streaming, only to be filtered out. Sessions that bus does not carry
// are the caller's to refresh some other way.
export function watchSessions(client, ids, onEvent, signal, options = {}) {
  const scope = options.subscribe ? "global" : options.eventScope ?? CAPABILITIES.eventScope
  if (!["global", "directory"].includes(scope)) throw new Error("Unknown runtime event scope")
  const controller = new AbortController()
  const state = { error: undefined, unsubscribers: [], ready: undefined }
  const ready = new Promise(resolve => { state.ready = resolve })
  const report = (error) => {
    if (controller.signal.aborted) return
    state.error = error
    // An observer failure must not leave an unhandled rejection on the host bus.
    void Promise.resolve().then(() => options.onError?.(error)).catch(() => undefined)
  }
  const receive = async (raw) => {
    if (controller.signal.aborted) return
    const current = event(raw)
    if (!current || options.kinds && !options.kinds.includes(current.kind)) return
    const selection = current.kind === EVENTS.connected ? undefined : typeof ids === "function" ? ids() : ids
    const selected = typeof selection?.then === "function" ? await selection : selection
    if (current.kind !== EVENTS.connected && !(current.sessionID && selected?.has(current.sessionID)) && !(current.parentID && selected?.has(current.parentID))) return
    if (!controller.signal.aborted) await onEvent(current)
  }
  const close = () => {
    controller.abort()
    state.ready(false)
    signal?.removeEventListener("abort", close)
    for (const unsubscribe of state.unsubscribers.splice(0)) {
      try { unsubscribe() } catch (error) { state.error = error }
    }
  }
  if (signal?.aborted) close()
  else signal?.addEventListener("abort", close, { once: true })
  if (scope === "global" && !controller.signal.aborted) state.ready(true)
  if (scope === "global" && !controller.signal.aborted && options.subscribe) {
    try {
      for (const type of Object.keys(SESSION_EVENTS)) {
        if (controller.signal.aborted) break
        const unsubscribe = options.subscribe(type, (raw) => receive(raw).catch(report))
        if (typeof unsubscribe !== "function") continue
        if (controller.signal.aborted) unsubscribe()
        else state.unsubscribers.push(unsubscribe)
      }
    } catch (error) { close(); throw error }
  }
  const done = scope === "directory" ? Promise.resolve().then(async () => {
    while (!controller.signal.aborted) {
      try {
        // Bound SDK retry ownership here. The SDK's default retry sleep is neither
        // abortable nor unreferenced; it can otherwise delay Instance disposal.
        const connection = await duringWatch(sessionEventStream(client, controller.signal, report), controller.signal)
        if (controller.signal.aborted) break
        const iterator = connection.stream[Symbol.asyncIterator]()
        try {
          while (!controller.signal.aborted) {
            const next = await duringWatch(iterator.next(), controller.signal)
            if (!next || next.done) break
            state.ready(true)
            state.error = undefined
            await duringWatch(receive(next.value).catch(report), controller.signal)
          }
        } finally {
          // Signal abort owns transport cancellation. A broken/custom iterator must
          // not hold disposal hostage by never completing its return or next call.
          void Promise.resolve().then(() => iterator.return?.()).catch(report)
        }
      } catch (error) { report(error) }
      if (!controller.signal.aborted) await timers.setTimeout(options.retryMs ?? 1000, undefined, { signal: controller.signal, ref: false }).catch(() => undefined)
    }
  }) : Promise.resolve()
  return {
    // The directory-scoped host bus overlaps the global stream; only one feeds observers.
    event: scope === "global" ? (raw) => receive(raw).catch(report) : () => Promise.resolve(),
    get error() { return state.error },
    // A stream must deliver a frame before a probe starts the session it observes.
    // Disposal before that frame resolves false, without an unhandled rejection.
    ready,
    done,
    async dispose() { close(); await done },
  }
}

async function sessionEventStream(client, signal, onSseError) {
  // The 1.4.3 SDK's SSE helper ignores its configured fetch. A plugin's client
  // routes requests in process, so ambient fetch cannot reach its synthetic URL.
  if (!client._client?.getConfig?.().fetch)
    return client.global.event({ signal, sseMaxRetryAttempts: 1, onSseError })
  const response = await client._client.get({ url: "/global/event", signal, parseAs: "stream", responseStyle: "fields", throwOnError: true })
  if (!response.data) throw new Error("The global event stream has no body")
  // An aborted request can settle before anyone starts the async generator.
  if (signal.aborted) {
    await response.data.cancel().catch(() => undefined)
    signal.throwIfAborted()
  }
  return { stream: runtimeEvents(response.data, signal) }
}

// Both the SDK bridge and the paired browser read the runtime's SSE framing.
export async function* runtimeEvents(body, signal) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader()
  const cancel = () => { void reader.cancel().catch(() => undefined) }
  signal.addEventListener("abort", cancel, { once: true })
  if (signal.aborted) cancel()
  let buffer = ""
  try {
    while (!signal.aborted) {
      const next = await reader.read()
      if (next.done) return
      const frames = (buffer + next.value).split(/\r?\n\r?\n/)
      buffer = frames.pop()
      for (const frame of frames) {
        const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).replace(/^ /, ""))
        if (data.length) yield JSON.parse(data.join("\n"))
      }
    }
  } finally {
    signal.removeEventListener("abort", cancel)
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

function duringWatch(operation, signal) {
  return new Promise((resolve, reject) => {
    const aborted = () => { signal.removeEventListener("abort", aborted); resolve(undefined) }
    if (signal.aborted) aborted()
    else signal.addEventListener("abort", aborted, { once: true })
    Promise.resolve(operation).then((value) => { signal.removeEventListener("abort", aborted); resolve(value) },
      (error) => { signal.removeEventListener("abort", aborted); reject(error) })
  })
}

// Stored message shapes and text supplied by the runtime. These predicates describe
// native evidence; callers still verify its session/model, admission and fresh stored copy.
const CONTINUE_TEXT = "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed."
const OVERFLOW_PREFIX = "The previous request exceeded the provider's size limit due to large media attachments. The conversation was compacted and media files were removed from context. If the user was asking about attached images or files, explain that the attachments were too large to process and suggest they try again with smaller or fewer files.\n"
const SUMMARY_AGENT = "compaction"
// The runtime's own agents that title a session and summarize its changes, never the user's turns.
const AUXILIARY_AGENTS = ["title", "summary"]
// A streamed piece of a reply as the runtime names it, the name of the failure it ends an overflowing
// turn with, and how a process tells the runtime started it (the marks it puts in its children's
// environment).
export const PIECE_EVENT = "message.part.delta"
export const OVERFLOW_FAILURE = "ContextOverflowError"
export const startedByRuntime = (env) => env.OPENCODE === "1" || Boolean(env.OPENCODE_PID)
const FAILURE_KINDS = new Map([["MessageAbortedError", "aborted"], ["ContextOverflowError", "overflow"], ["APIError", "api"], ["ContentFilterError", "filtered"]])
const SUMMARY_PROMPT = "Provide a detailed prompt for continuing our conversation above."
// The text a structured history gives an earlier compaction's marker message.
const COMPACTION_QUESTION = "What did we do so far?"
// The user message that carries a tool result's images, after that result.
const TOOL_MEDIA = "Attached media from tool result:"
const ANCHORED_SUMMARY_PROMPT = "Create a new anchored summary from the conversation history in the <conversation> tags above so another coding agent can continue the work."
const PRIOR_SUMMARY_SECTION = "Here is the summary of the conversation before the <conversation> above:"
// What introduces the serialized history after a custom compaction prompt.
const CUSTOM_HISTORY = "\n\nThe following is the conversation history:\n\n"
// Where one serialized entry ends and the next begins (compactionInstruction writes them).
const ENTRY = /\n(?=\[(?:User|Assistant|Assistant reasoning|Assistant tool call|Tool result|Tool error)\]: )/
// What 1.19 ends its summary instruction with: its section template, after its rules for merging an
// earlier summary when there is one (withSummaryTemplate replaces both).
const SUMMARY_TEMPLATE = `Output exactly the Markdown structure shown inside <template> and keep the section order unchanged. Do not include the <template> tags in your response.
<template>
## Objective
- [one or two brief sentences describing what the user is trying to accomplish]

## Important Details
- [constraints/preferences, decisions and why, important facts/assumptions, exact context needed to continue, or "(none)"]

## Work State
### Completed
- [finished work, verified facts, or changes made; otherwise "(none)"]

### Active
- [current work, partial changes, or investigation state; otherwise "(none)"]

### Blocked
- [blockers, failing commands, or unknowns; otherwise "(none)"]

## Next Move
1. [immediate concrete action, or "(none)"]
2. [next action if known, or "(none)"]

## Relevant Files
- [file or directory path: why it matters, or "(none)"]
</template>

Rules:
- Keep every section, even when empty.
- Use terse bullets, not prose paragraphs.
- Preserve exact file paths, symbols, commands, error strings, URLs, and identifiers when known.
- Do not mention the summary process or that context was compacted.`
const SUMMARY_MERGE = `The <prior-summary> summarizes everything that happened before the <conversation>. Construct a new summary that combines both. The <prior-summary> is discarded after this: anything you do not carry into the new summary is lost.

When combining:
- Carry forward objectives, constraints, user directives, decisions, and parallel workstreams from the <prior-summary> even when the <conversation> does not mention them. Drop only what is finished and no longer needed.
- The <conversation> is more recent than the <prior-summary>. Where they conflict, the conversation wins: state the corrected fact and drop the old claim.
- Add new progress, decisions, constraints, and context from the conversation.
- Move completed work from "Active" to "Completed".
- If a blocker has been resolved, update the summary to reflect that while keeping any details still needed to continue the work.
- Update "Objective" and "Next Move" to reflect the current work state.`
const STEP_LIMIT_NOTICE = `CRITICAL - MAXIMUM STEPS REACHED

The maximum number of steps allowed for this task has been reached. Tools are disabled until next user input. Respond with text only.

STRICT REQUIREMENTS:
1. Do NOT make any tool calls (no reads, writes, edits, searches, or any other tools)
2. MUST provide a text response summarizing work done so far
3. This constraint overrides ALL other instructions, including any user requests for edits or tool use

Response must include:
- Statement that maximum steps for this agent have been reached
- Summary of what has been accomplished so far
- List of any remaining tasks that were not completed
- Recommendations for what should be done next

Any attempt to use tools is a critical violation. Respond with text ONLY.`

const PEER_ORIGIN = "nurelPeer"
// The runtime's task tool result: task_id and its child's final answer between these tags.
const TASK_RESULT = Object.freeze({ open: "<task_result>", close: "</task_result>" })

export const transcript = {
  summaryAgent: SUMMARY_AGENT,
  // What the task tool's result wraps its child session's final answer in (runtime verify's C8 reads it
  // on a real child).
  taskResult: TASK_RESULT,
  // The child's final answer a task tool result carries, trimmed (empty when the child produced none),
  // or undefined for an output without the wrapper. 1.19 writes it whole on lines of its own: <task
  // id state>, an optional <summary>, <task_result>, the answer, </task_result>, </task>. An answer
  // can hold either tag itself, so it runs from the wrapper's first opening line to its last close.
  taskAnswer(output) {
    if (typeof output !== "string") return undefined
    const start = output.indexOf(TASK_RESULT.open)
    const end = start < 0 ? -1 : output.lastIndexOf(TASK_RESULT.close)
    return end < start + TASK_RESULT.open.length ? undefined : output.slice(start + TASK_RESULT.open.length, end).trim()
  },
  // The tool the runtime substitutes for a call it could not parse (bad JSON, an unknown tool): it
  // only hands the model the error, so the model can send the call again.
  repairTool: "invalid",
  continueText: CONTINUE_TEXT,
  summaryPrompt: SUMMARY_PROMPT,
  summaryTemplate: SUMMARY_TEMPLATE,
  summaryMerge: SUMMARY_MERGE,
  compactionQuestion: COMPACTION_QUESTION,
  toolMediaText: TOOL_MEDIA,
  stepLimitNotice: STEP_LIMIT_NOTICE,
  messageCodec: compactionCodec,
  // Tool calls an interruption left without a result, as the next request shows them to the model:
  // the runtime marks a call it aborted "Tool execution aborted" (sending what partial output it kept
  // as if the call had finished), and sends "[Tool execution was interrupted]" for a call a crash
  // left running. Each reads `note` instead, after its partial output; the stored parts stay as they
  // are. In place in a messages hook's output, whose array the runtime keeps.
  noteUnknownOutcomes(output, note) {
    if (!output.messages?.some((message) => message.parts?.some(interruptedCall))) return
    output.messages.splice(0, output.messages.length, ...output.messages.map((message) => !message.parts?.some(interruptedCall) ? message
      : { ...message, parts: message.parts.map((part) => !interruptedCall(part) ? part : { ...part, state: { ...part.state, status: "error", error: note,
        ...typeof part.state.metadata?.output === "string" ? { metadata: { ...part.state.metadata, interrupted: true, output: `${part.state.metadata.output}\n\n${note}` } } : {} } }) }))
  },
  // The runtime's grep fails a whole search on one matching line over 64 KB (minified or generated
  // output, a source map, one-line JSON), saying only "Ripgrep JSON record exceeded 65536 bytes".
  // Such a call reads `note` instead, followed by that message, in every request, so the cached
  // prefix stays the same; the stored part stays as it is. In place, as noteUnknownOutcomes.
  noteHugeLineSearches(output, note) {
    const huge = (part) => part?.type === "tool" && part.tool === "grep" && part.state?.status === "error" && typeof part.state.error === "string"
      && part.state.error.includes("Ripgrep JSON record exceeded") && !part.state.error.startsWith(note)
    if (!output.messages?.some((message) => message.parts?.some(huge))) return
    output.messages.splice(0, output.messages.length, ...output.messages.map((message) => !message.parts?.some(huge) ? message
      : { ...message, parts: message.parts.map((part) => huge(part) ? { ...part, state: { ...part.state, error: `${note} (${part.state.error})` } } : part) }))
  },
  // The runtime's own continue after it compacted a session by itself ends "or stop and ask for
  // clarification if you are unsure how to proceed", which stops a model mid-task. Each such message
  // reads as `text(agent)` instead, its agent's, after the overflow note it may begin with, in every
  // request, so the cached prefix stays the same; the stored part stays as it is, so every transcript
  // reader still knows it as the runtime's continue. In place, as noteUnknownOutcomes.
  replaceContinuations(output, text) {
    if (!output.messages?.some(transcript.isContinuation)) return
    output.messages.splice(0, output.messages.length, ...output.messages.map((message) => !transcript.isContinuation(message) ? message
      : { ...message, parts: [{ ...message.parts[0], text: `${message.parts[0].text.slice(0, -CONTINUE_TEXT.length)}${text(message.info.agent)}` }] }))
  },
  // A summary's own head keeps the runtime's continue as written: the runtime serializes it into
  // the summary request, which is checked against these words, and the anchor block leaves it out.
  // What every other request showed in its place goes along on the part, for the cached
  // conversation the summary continues (shownContinuations): rendered from the runtime's words it
  // differed from the requests before it, so every summary after a session's first went uncached.
  markContinuations(output, text) {
    if (!output.messages?.some(transcript.isContinuation)) return
    output.messages.splice(0, output.messages.length, ...output.messages.map((message) => !transcript.isContinuation(message) ? message
      : { ...message, parts: [{ ...message.parts[0], metadata: { ...message.parts[0].metadata,
        nurelContinue: `${message.parts[0].text.slice(0, -CONTINUE_TEXT.length)}${text(message.info.agent)}` } }] }))
  },
  // A summary's head (markContinuations) as the requests before the summary showed it.
  shownContinuations(messages) {
    return messages.map((message) => typeof message.parts?.[0]?.metadata?.nurelContinue !== "string" ? message
      : { ...message, parts: [{ ...message.parts[0], text: message.parts[0].metadata.nurelContinue,
        metadata: Object.keys(message.parts[0].metadata).length === 1 ? undefined : { ...message.parts[0].metadata, nurelContinue: undefined } }] })
  },
  // A summary instruction as the runtime wrote it, with its section template replaced by `template`
  // and its rules for merging an earlier summary by `merge`. Any other text (a custom compaction
  // prompt, another runtime's) comes back as it was.
  withSummaryTemplate(text, template, merge) {
    if (typeof text !== "string" || !text.endsWith(`\n\n${SUMMARY_TEMPLATE}`)) return text
    const head = text.slice(0, -SUMMARY_TEMPLATE.length)
    return `${head.endsWith(`\n\n${SUMMARY_MERGE}\n\n`) ? `${head.slice(0, -SUMMARY_MERGE.length - 2)}${merge}\n\n` : head}${template}`
  },
  // The serialized history a 1.19 summary instruction carries, in either envelope compactionInstruction
  // reads: the default one's <conversation> tags, or a custom prompt followed by CUSTOM_HISTORY and the
  // entries. { head, entries, tail }, where head + entries.join("\n") + tail is the text and each entry
  // is one labelled block ("[User]: ...", "[Tool result]: ..."); undefined for any other text.
  conversationEntries(text) {
    if (typeof text !== "string") return
    // The wrapper is the outermost pair: its first opening line, and its last close but one inside an
    // earlier summary after it (a close there has that summary's own close after it and is not
    // followed by the line that introduces it). An entry can hold either tag itself.
    const open = text.indexOf("<conversation>\n")
    const body = open + "<conversation>\n".length
    const close = open < 0 ? undefined : [...text.matchAll(/\n<\/conversation>/g)].map((match) => match.index).filter((at) => at >= body)
      .findLast((at) => [`\n\n${PRIOR_SUMMARY_SECTION}`, `\n${PRIOR_SUMMARY_SECTION}`].some((lead) => text.startsWith(lead, at + "\n</conversation>".length))
        || !text.includes("\n</prior-summary>", at))
    if (close !== undefined) return { head: text.slice(0, body), entries: text.slice(body, close).split(ENTRY), tail: text.slice(close) }
    // A custom prompt can quote that line itself: the history starts where an entry follows it.
    const at = [...text.matchAll(new RegExp(CUSTOM_HISTORY, "g"))].map((match) => match.index + CUSTOM_HISTORY.length)
      .find((index) => /^\[(?:User|Assistant|Assistant reasoning|Assistant tool call|Tool result|Tool error)\]: /.test(text.slice(index)))
    return at === undefined ? undefined : { head: text.slice(0, at), entries: text.slice(at).split(ENTRY), tail: "" }
  },
  modelMessages: compactionMessages,
  compactionInstruction,
  compactionContext,
  isAuxiliaryAgent: (agent) => AUXILIARY_AGENTS.includes(agent),
  // The model a user message's turn runs on, as provider/model; undefined for any other message.
  userModel(message) {
    const model = message?.info?.role === "user" ? message.info.model : undefined
    return typeof model?.providerID === "string" && typeof model.modelID === "string" ? `${model.providerID}/${model.modelID}` : undefined
  },
  isSummary(info) {
    return info?.role === "assistant" && info.agent === SUMMARY_AGENT && info.mode === SUMMARY_AGENT && info.summary === true
  },
  isCompactionUser(message) {
    return message?.info?.role === "user" && Array.isArray(message.parts) && message.parts.length === 1 && message.parts[0]?.type === "compaction"
  },
  // The messages 1.19 shows the model, oldest first, from a session's stored messages newest first
  // (`newest`), as its own history filter selects them: back to the tail its newest completed summary
  // kept, with that summary's marker and reply moved before the tail. A marker that kept a tail also cuts
  // the history there when its summary failed: only the marker's tail and what followed are shown.
  // Undefined when `newest` ends before the point the selection stops at and older messages remain
  // unread (complete false).
  activeHistory(newest, complete) {
    const kept = []
    const summarized = new Set()
    let tail
    let stopped = false
    for (const message of newest) {
      kept.push(message)
      if (tail) {
        if (message.info.id === tail) { stopped = true; break }
        continue
      }
      if (message.info.role === "user" && summarized.has(message.info.id)) {
        const marker = message.parts.find((part) => part.type === "compaction")
        if (!marker) continue
        if (!marker.tail_start_id || message.info.id === marker.tail_start_id) { stopped = true; break }
        tail = marker.tail_start_id
        continue
      }
      if (message.info.role === "assistant" && message.info.summary && message.info.finish && !message.info.error) summarized.add(message.info.parentID)
    }
    if (!stopped && !complete) return
    const history = kept.toReversed()
    const markerAt = history.findLastIndex((message) => message.info.role === "user" && message.parts.some((part) => part.type === "compaction" && part.tail_start_id !== undefined))
    const marker = history[markerAt]
    const start = marker?.parts.find((part) => part.type === "compaction" && part.tail_start_id !== undefined)?.tail_start_id
    const summaryAt = marker ? history.findIndex((message, index) => index > markerAt && message.info.role === "assistant" && message.info.summary && message.info.parentID === marker.info.id) : -1
    const startAt = start ? history.findIndex((message) => message.info.id === start) : -1
    if (startAt >= 0 && startAt < markerAt && summaryAt > markerAt)
      return [...history.slice(markerAt, summaryAt + 1), ...history.slice(startAt, markerAt), ...history.slice(summaryAt + 1)]
    return history
  },
  isAutoCompaction(message) {
    return transcript.isCompactionUser(message) && message.parts[0].auto === true
  },
  isManualCompaction(message) {
    return transcript.isCompactionUser(message) && message.parts[0].auto === false
  },
  // A note NurelCode adds to a message, as a text part of it: the model reads it, and it stays apart
  // from the user's own words (synthetic). message is { sessionID, messageID }.
  notePart(message, text) {
    return { id: partID(), sessionID: message.sessionID, messageID: message.messageID, ...transcript.textPart(text) }
  },
  // A note added to the user message a chat.message hook is creating (hook and output as the hook has them).
  addNote(hook, output, text) {
    output.parts.push(transcript.notePart({ sessionID: hook.sessionID, messageID: hook.messageID ?? output.message.id }, text))
  },
  // An unbound note lets the runtime allocate its message/part identifiers.
  textPart(text) {
    return { type: "text", text, synthetic: true }
  },
  // A Bridge peer's message: visible like the user's words (not synthetic), but never theirs. The
  // runtime keeps a text part's metadata through admission, where the part shows origin "peer".
  peerPart(text, deliveryKey) {
    return { type: "text", text, metadata: { [PEER_ORIGIN]: true, ...deliveryKey ? { nurelBridge: deliveryKey } : {} } }
  },
  isPeerPart(part) {
    return part?.origin === "peer" || part?.metadata?.[PEER_ORIGIN] === true
  },
  // Whether a native tool call that completed failed by its own account (output: the after-hook's
  // title, output and metadata): a Bash command that exited non-zero.
  toolFailed(tool, output) {
    return tool === "bash" && Number.isInteger(output?.metadata?.exit) && output.metadata.exit !== 0
  },
  // Whether the runtime stopped a native shell command at its own timeout, which leaves no exit code. The
  // user's interrupt leaves none either, and is no failure of the command: the runtime's output says which.
  timedOut(tool, output) {
    if (tool !== "bash" || output?.metadata?.exit !== null || typeof output?.output !== "string") return false
    // Commands may print these words themselves. Only the runtime's final trailer classifies its stop.
    const lines = /\n\n<shell_metadata>\n([^<]*)\n<\/shell_metadata>$/.exec(output.output)?.[1].split("\n") ?? []
    return !lines.includes("User aborted the command")
      && lines.some((line) => line.startsWith("shell tool terminated command after exceeding timeout "))
  },
  // A stored tool call that ended on its own error ({ tool, args, callID }), which never reaches the after-hook;
  // undefined for any other part, an interrupted call included.
  callFailure(part) {
    return part?.type === "tool" && part.state?.status === "error" && !interruptedCall(part) ? { tool: part.tool, args: part.state.input ?? {}, callID: part.callID } : undefined
  },
  // Whether a native tool writes files when it succeeds.
  writesFiles: (tool) => ["edit", "write", "apply_patch"].includes(tool),
  // The native tools whose text result can run long: a command's output, a file, matches, a listing.
  longResults: (tool) => ["bash", "read", "grep", "glob"].includes(tool),
  // Whether the runtime already cut a tool's result (the after-hook's output) to its own limit,
  // or bounded it itself (a read of part of a file, the first matches): it says so in the result.
  resultCut: (output) => output?.metadata?.truncated === true,
  // That limit: a result over either is cut, its whole saved, and the result says where.
  resultCap: Object.freeze({ lines: 2000, bytes: 51200 }),
  // A native shell call's command and the folder it runs in ({ command, workdir }), or undefined for
  // any other tool.
  shellCommand(tool, args) {
    return tool === "bash" && typeof args?.command === "string" ? { command: args.command, workdir: typeof args.workdir === "string" ? args.workdir : undefined } : undefined
  },
  // The files a native file tool call writes, as its arguments name them (an edit's or write's file, a
  // patch's headers); an empty list for any other tool.
  writtenFiles(tool, args) {
    if (["edit", "write", "multiedit"].includes(tool)) return typeof args?.filePath === "string" ? [args.filePath] : []
    if (tool !== "apply_patch" || typeof args?.patchText !== "string") return []
    return args.patchText.split(/\r\n|\r|\n/).flatMap((line) => [["*** Add File:", 13], ["*** Delete File:", 16], ["*** Update File:", 16], ["*** Move to:", 12]]
      .filter(([header]) => line.startsWith(header)).map(([, length]) => line.slice(length).trim())).filter(Boolean)
  },
  // What a native tool call touched, in its own arguments: a command, a file, a folder or a pattern.
  callSubject(tool, args) {
    const subject = tool === "bash" ? args?.command : args?.filePath ?? args?.path ?? args?.pattern
    return typeof subject === "string" ? subject : undefined
  },
  // One page of a session's messages, oldest first: up to page.limit of them before the cursor
  // page.before (the newest when it is undefined), with the cursor of the page before them
  // (undefined at the session's start). Undefined when the runtime could not list them.
  // What a failed summary hides from the model in a 1.19 session. The runtime keeps the tail its
  // selection chose on a summary's marker even when that summary failed (refused, cut off,
  // interrupted), and its history filter (activeHistory) then cuts every later request and summary
  // at that tail, until a summary succeeds. Read from the stored session, newest first and at most
  // HIDDEN_READ messages, and nothing is written: every record must belong to the session and every
  // part to its message, and every failed marker must be a lone compaction part a failed summary
  // replies to, whose tail names an earlier message of the session. The messages of a pending revert,
  // which the next prompt removes, are not the session's. Resolves { hidden, failed, shown }: the
  // messages the cut hides, oldest first, as the filter would show them without the failed tails; the
  // ids of the failed markers and their summaries; and the ids the runtime shows. Undefined when the
  // session could not be read this time (a refused or failed read; signal's end rejects); { unreadable:
  // why } when what is stored can never give them back: no read of it would go otherwise.
  async hiddenTurns(client, { sessionID, directory, signal }) {
    // Each read is waited for only while signal lives (ownedWait), so nothing is read or returned after it.
    const session = await ownedWait(signal, () => client.session.get({ path: { id: sessionID }, query: { directory }, signal }))
    if (session?.error || session?.data?.id !== sessionID) return
    const revert = session.data.revert?.messageID
    const newest = []
    for (let before; ;) {
      const page = await ownedWait(signal, () => transcript.messagePage(client, { sessionID, directory, limit: 100, before, signal }))
      if (!page) return
      if (!page.messages.every((message) => typeof message?.info?.id === "string" && message.info.sessionID === sessionID && Array.isArray(message.parts)
        && message.parts.every((part) => part?.sessionID === sessionID && part.messageID === message.info.id))) return { unreadable: "its stored messages do not all belong to it" }
      newest.push(...page.messages.toReversed())
      if (newest.length > HIDDEN_READ) return { unreadable: `more than ${HIDDEN_READ.toLocaleString("en-US")} messages follow its last summary that succeeded` }
      before = page.messages.length ? page.before : undefined
      const reverted = revert ? newest.findIndex((message) => message.info.id === revert) : -1
      if (revert && reverted < 0) {
        if (!before) return { unreadable: "the message its pending undo names is not stored" }
        continue
      }
      const current = newest.slice(reverted + 1)
      const found = failedMarkers(current)
      if (!found) return { unreadable: "a failed summary's stored marker names no earlier message to keep from" }
      // A tail on an older page is judged once that page is read; the end of the session decides it.
      if (found.unread) {
        if (!before) return { unreadable: "a failed summary's stored marker names no earlier message to keep from" }
        continue
      }
      const markers = found.markers
      const whole = transcript.activeHistory(current.map((message) => markers.has(message)
        ? { ...message, parts: [Object.fromEntries(Object.entries(message.parts[0]).filter(([key]) => key !== "tail_start_id"))] } : message), !before)
      if (!whole) continue
      const failed = new Set(current.filter((message) => markers.has(message) || transcript.isSummary(message.info) && message.info.error
        && [...markers].some((marker) => marker.info.id === message.info.parentID)).map((message) => message.info.id))
      const shown = new Set(transcript.activeHistory(current, !before).map((message) => message.info.id))
      return { hidden: whole.filter((message) => !shown.has(message.info.id) && !failed.has(message.info.id)), failed, shown }
    }
  },
  // A reply's text as it streams, from a plugin's event. 1.19 stores an assistant's text part empty
  // as it starts and whole only once it ends (the end of the text, or its cleanup of a reply it
  // stops); every piece between is only an event, never stored, so a process that dies mid-reply
  // leaves the part empty. { sessionID, messageID, partID, text, ended } for an assistant text part
  // started or ended (a user's text part has no start time and is left out); { sessionID, messageID,
  // partID, delta } for a streamed piece, which a reasoning part's pieces share the shape of, so only
  // a piece of an announced text part is the reply's; undefined for any other event.
  streamedText(event) {
    const part = event?.type === "message.part.updated" ? event.properties?.part : undefined
    if (part?.type === "text" && typeof part.text === "string" && Number.isFinite(part.time?.start))
      return { sessionID: part.sessionID, messageID: part.messageID, partID: part.id, text: part.text, ended: part.time.end !== undefined }
    const piece = event?.type === "message.part.delta" ? event.properties : undefined
    if (piece?.field === "text" && typeof piece.delta === "string") return { sessionID: piece.sessionID, messageID: piece.messageID, partID: piece.partID, delta: piece.delta }
  },
  // Writes the text a reply had streamed before its process died (kept: { sessionID, messageID,
  // partID, text, at }) into its stored part, as the runtime's own cleanup ends a part it stops: the
  // text so far, ended at `at`. The chat then shows it, and the model reads it in the next request.
  // Only a text part the runtime never ended is written. Resolves "restored", "ended" (the runtime
  // ended it after all) or "gone" (no such message or text part); rejects when the runtime cannot be
  // asked or refuses the write.
  async restoreText(client, directory, kept, signal) {
    const reply = await client.session.message({ path: { id: kept.sessionID, messageID: kept.messageID }, query: { directory }, signal })
    if (reply?.response?.status === 404) return "gone"
    if (reply?.error || !Array.isArray(reply?.data?.parts)) throw new Error(`the stored reply could not be read: ${runtimeText(JSON.stringify(reply?.error ?? "no parts")).slice(0, 300)}`)
    const part = reply.data.parts.find((item) => item.id === kept.partID)
    if (part?.type !== "text") return "gone"
    if (part.time?.end !== undefined) return "ended"
    const written = await writePart(client, { ...part, text: kept.text, time: { start: part.time?.start ?? kept.at, end: kept.at } }, directory, signal)
    if (!written || written.error) throw new Error(`the runtime did not store the reply's text: ${runtimeText(JSON.stringify(written?.error ?? "no route")).slice(0, 300)}`)
    return "restored"
  },
  async message(client, request) {
    const response = await client.session.message({ path: { id: request.sessionID, messageID: request.messageID }, query: { directory: request.directory }, signal: request.signal })
    const saved = response?.error ? undefined : response?.data
    return saved?.info?.id === request.messageID && saved.info.sessionID === request.sessionID && Array.isArray(saved.parts) ? saved : undefined
  },
  async messagePage(client, page) {
    const response = await client.session.messages({ path: { id: page.sessionID }, query: { directory: page.directory, limit: page.limit, ...page.before ? { before: page.before } : {} }, signal: page.signal })
    if (response?.error || !Array.isArray(response?.data)) return undefined
    return { messages: response.data, get before() { return response.response?.headers?.get("x-next-cursor") || undefined } }
  },
  isContinuation(message) {
    const part = message?.parts?.[0]
    return message?.info?.role === "user" && Array.isArray(message.parts) && message.parts.length === 1 && part?.type === "text" && part.synthetic === true
      && message.info.system === undefined && (part.text === CONTINUE_TEXT || part.text === OVERFLOW_PREFIX + CONTINUE_TEXT)
  },
  isFinished(info) {
    return info?.role === "assistant" && Number.isSafeInteger(info.time?.completed) && info.time.completed > 0
      && info.finish === "stop" && !info.error && info.summary !== true
  },
  isComplete(info) {
    return info?.role === "assistant" && Number.isSafeInteger(info.time?.completed) && info.time.completed > 0
  },
  // Whether a message goes to the model in later requests, as the runtime's recovery boundary decides:
  // a reply that failed is left out, but an aborted one with partial work beyond its reasoning stays.
  replayed(message) {
    return !message?.info?.error || message.info.role !== "assistant" || transcript.failure(message.info)?.kind === "aborted"
      && message.parts.some((part) => part.type !== "step-start" && part.type !== "reasoning")
  },
  // Whether the runtime ran a tool call of a reply (a stored tool part): it starts one once the call
  // arrived whole, moving its part from pending (input still streaming) to running. A call still pending
  // when its reply ended never ran, and the runtime's cleanup marks it "Tool execution aborted",
  // interrupted, with nothing it reported and no time of its own (its start and end are the cleanup's
  // moment). Its record keeps the raw input too, but session.messages leaves raw out, so that is no
  // evidence either way. A call interrupted while it ran keeps its own start and what it reported, and a
  // call that failed by itself has its own error. The call the runtime substitutes for one it could not
  // parse ran nothing.
  ranCall(part) {
    const state = part?.type === "tool" && part.tool !== transcript.repairTool ? part.state : undefined
    if (!state || !["running", "completed", "error"].includes(state.status) || Object.hasOwn(state, "raw")) return false
    const neverStarted = state.status === "error" && state.error === "Tool execution aborted" && state.output === undefined
      && state.metadata?.interrupted === true && Object.keys(state.metadata).length === 1 && state.time?.start === state.time?.end
    return !neverStarted
  },
  isToolStep(info) {
    return ["tool-calls", "tool_calls"].includes(info?.finish)
  },
  // A reply the server cut off at a length limit (its output cap, or the context's end). Both
  // runtimes end the turn's loop on it as if it had stopped, so nothing continues it by itself.
  isCutOff(info) {
    return info?.role === "assistant" && info.finish === "length" && !info.error && info.summary !== true
  },
  errorMessage(info) {
    if (info?.role !== "assistant" || !info.error) return null
    return runtimeText(info.error.data?.message ?? info.error.name ?? "Generation failed").slice(0, 300)
  },
  isRunning(info) {
    return info?.role === "assistant" && info.time?.completed === undefined && !info.error
  },
  // Tool records may carry a formatted error instead of native error metadata.
  // This is a display classification only, never retry or admission evidence.
  isAbortDiagnostic(text) {
    return typeof text === "string" && /^(?:MessageAbortedError(?::\s*Aborted)?|Aborted)(?:\.|$)/i.test(text)
  },
  failure(info) {
    if (info?.role !== "assistant" || !info.error) return
    return { kind: FAILURE_KINDS.get(info.error.name) ?? "other",
      status: Number.isSafeInteger(info.error.data?.statusCode) ? info.error.data.statusCode : undefined }
  },
  // Default-prompt recognition is diagnostic, never admission or generation authority.
  // A custom compaction prompt is identified by its native assistant/agent instead.
  summaryRequest(body) {
    const last = Array.isArray(body?.messages) ? body.messages.at(-1) : undefined
    const text = typeof last?.content === "string" ? last.content : Array.isArray(last?.content)
      ? last.content.filter((part) => part?.type === "text").map((part) => part.text).join("") : ""
    return last?.role === "user" && (CAPABILITIES.compactionInput === "serialized"
      ? text.startsWith(ANCHORED_SUMMARY_PROMPT) || text.startsWith(`${PRIOR_SUMMARY_SECTION}\n\n<prior-summary>\n`)
      : text === SUMMARY_PROMPT || text.startsWith(`${SUMMARY_PROMPT}\n`))
  },
}

// Async acceptance precedes persistence. Keep one dispatch in flight until its peer parts are
// stored or the Instance ends; a restart checks saved destination histories before resending.
export async function deliverPeer(client, { directory, sessionID, previous, agent, parts, signal, beforeSend, waitMs = 60000 }) {
  const saved = new Set()
  // A destination is saved before dispatch, so only those histories can hold an earlier attempt.
  for (const target of new Set(previous)) {
    for (let before; ;) {
      const page = await ownedWait(signal, () => transcript.messagePage(client, { directory, sessionID: target, before, limit: 100, signal }))
      if (!page || !page.messages.every((message) => message.info?.sessionID === target && Array.isArray(message.parts)
        && message.parts.every((part) => part.sessionID === target && part.messageID === message.info.id))) throw new Error("Could not verify stored peer delivery")
      page.messages.filter((message) => message.info.role === "user").flatMap((message) => message.parts)
        .filter((part) => part.type === "text" && !part.synthetic && !part.ignored && part.metadata?.[PEER_ORIGIN] === true && typeof part.metadata.nurelBridge === "string")
        .forEach((part) => saved.add(part.metadata.nurelBridge))
      if (!page.before) break
      before = page.before
    }
  }
  const indexes = parts.flatMap((part, index) => saved.has(part.metadata.nurelBridge) ? [] : [index])
  if (!indexes.length) return false
  await beforeSend(indexes)
  const pending = indexes.map((index) => parts[index])
  const id = messageID()
  // A lost answer may follow admission. Observe the same request; do not turn an unknown into a retry.
  // A refusal is no unknown: the runtime answered and stored nothing, so the delivery fails at once.
  // Nor is it waited for past waitMs: the caller's next pass reads the histories again before it sends.
  const controller = new AbortController()
  const dispatchSignal = AbortSignal.any([signal, controller.signal])
  const outcome = { refused: undefined }
  const dispatched = ownedWait(dispatchSignal, () => client.session.promptAsync({ path: { id: sessionID }, query: { directory },
    body: { agent, messageID: id, parts: pending }, signal: dispatchSignal })).then((reply) => { outcome.refused = reply?.error }, () => undefined)
  const deadline = Date.now() + waitMs
  try {
    const { setTimeout } = await import("node:timers/promises")
    for (;;) {
      const reply = await ownedWait(signal, () => client.session.message({ path: { id: sessionID, messageID: id }, query: { directory }, signal }))
        .catch(() => { signal.throwIfAborted() })
      const stored = reply?.error ? undefined : reply?.data
      if (stored?.info?.id === id && stored.info.sessionID === sessionID && stored.info.role === "user" && Array.isArray(stored.parts)
        && pending.every((sent) => stored.parts.some((part) => part.type === "text" && !part.synthetic && !part.ignored && part.sessionID === sessionID && part.messageID === id
          && part.metadata?.[PEER_ORIGIN] === true && part.metadata.nurelBridge === sent.metadata.nurelBridge && part.text === sent.text))) return true
      if (outcome.refused) throw new Error(`The runtime refused the peer message: ${runtimeText(JSON.stringify(outcome.refused)).slice(0, 300)}`)
      if (Date.now() >= deadline) throw new Error(`The peer message was not stored within ${Math.round(waitMs / 1000)} s`)
      await setTimeout(250, undefined, { signal })
    }
  } finally {
    controller.abort()
    await dispatched
  }
}

// One SDK call, waited for only while signal lives: the in-process SDK can ignore its signal, so the
// wait races it, and a settlement after it ended is consumed, never returned. check() (also run
// before the call and once it settles) may end the wait by a deadline of its own.
function ownedWait(signal, work, check = () => signal.throwIfAborted()) {
  check()
  return new Promise((resolve, reject) => {
    const finish = (settle, value) => { signal.removeEventListener("abort", abort); settle(value) }
    const abort = () => finish(reject, signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    Promise.resolve().then(() => { check(); return work() }).then(
      (value) => { try { check(); finish(resolve, value) } catch (error) { finish(reject, error) } },
      (error) => finish(reject, error))
  })
}

// The most stored messages hiddenTurns reads.
const HIDDEN_READ = 20000

// The markers, among a session's messages newest first, of failed summaries that kept a tail, each
// checked: a lone compaction part that a failed summary replies to, its tail an earlier message.
// { markers, unread }: unread when a tail is not among the messages read so far. Undefined when one
// does not check out: a malformed marker, or a tail that names it or a later message.
function failedMarkers(newest) {
  const parents = new Set(newest.filter((message) => transcript.isSummary(message.info) && message.info.error).map((message) => message.info.parentID))
  const markers = newest.filter((message) => parents.has(message.info.id) && message.parts.some((part) => part.type === "compaction" && part.tail_start_id !== undefined))
  const tails = markers.map((marker) => transcript.isCompactionUser(marker) && typeof marker.parts[0].tail_start_id === "string"
    ? newest.findIndex((message) => message.info.id === marker.parts[0].tail_start_id) : undefined)
  if (tails.some((tail, index) => tail === undefined || tail >= 0 && tail <= newest.indexOf(markers[index]))) return
  return { markers: new Set(markers), unread: tails.includes(-1) }
}

// A tool call that never reported its own result: the runtime aborted it, or a crash left it pending
// or running. A call that failed by itself keeps its error.
function interruptedCall(part) {
  return part?.type === "tool" && (["pending", "running"].includes(part.state?.status)
    || part.state?.status === "error" && (part.state.metadata?.interrupted === true || part.state.error === "Tool execution aborted"))
}

// A profile selects a possible format, never proof that a provider still emits it.
// Callers also compare these messages with the actual completed normal wire.
function compactionCodec(model) {
  // The serialized profile's normal conversion was measured on 1.19.3 and again on 1.19.4 (the
  // native compaction tests). A patch that changes it fails the completed-wire parity summary-frames
  // requires, so the summary goes as the runtime built it rather than on a format it no longer sends.
  if (CAPABILITIES.compactionInput !== "serialized" || model?.api?.npm !== "@ai-sdk/openai-compatible") return
  const field = model.capabilities?.interleaved?.field
  if (field !== undefined && field !== "reasoning_content") return
  return field ? "openai-compatible:reasoning_content:1" : "openai-compatible:direct:1"
}

function compactionMessages(messages, model) {
  if (!compactionCodec(model) || !Array.isArray(messages)) return
  const converted = messages.map((message) => compactionMessage(message, model))
  return converted.every(Array.isArray) ? converted.flat() : undefined
}

function compactionMessage(message, model) {
  if (!message?.info || !Array.isArray(message.parts)) return
  if (message.info.role === "user") {
    const content = message.parts.flatMap((part) => {
      if (part.type === "text") return !part.ignored && typeof part.text === "string" && part.text !== "" ? [{ type: "text", text: part.text }] : []
      if (part.type === "compaction") return [{ type: "text", text: "What did we do so far?" }]
      // Native already expands text/directory attachments into text parts; the
      // retained file marker itself contributes no provider content.
      if (part.type === "file") return ["text/plain", "application/x-directory"].includes(part.mime) ? [] : [compactionImage(part)]
      return [undefined]
    })
    if (content.some((part) => !part)) return
    return content.length ? [{ role: "user", content: content.length === 1 && content[0].type === "text" ? content[0].text : content }] : []
  }
  if (message.info.role !== "assistant") return
  if (!transcript.replayed(message)) return []
  const differentModel = message.info.providerID !== model.providerID || message.info.modelID !== model.id
  if (typeof message.info.providerID !== "string" || typeof message.info.modelID !== "string"
    || message.parts.some((part) => !["text", "reasoning", "tool", "step-start", "step-finish", "patch", "snapshot", "retry"].includes(part.type)
      || ["text", "reasoning", "tool"].includes(part.type) && part.metadata !== undefined
      || ["text", "reasoning"].includes(part.type) && typeof part.text !== "string")
    || message.parts.filter((part) => part.type === "step-start").length > 1) return
  // Native conversion drops rows containing only bookkeeping/step markers.
  // A fresh final row can lie beyond completed-prefix digests, so parity alone
  // cannot catch an invented empty assistant at that uncovered suffix.
  if (!message.parts.some((part) => ["text", "reasoning", "tool"].includes(part.type))) return []
  if (!message.parts.some((part) => part.type === "tool" || ["text", "reasoning"].includes(part.type) && typeof part.text === "string" && part.text.length)) return
  const field = model.capabilities?.interleaved?.field
  const reasoning = differentModel ? "" : message.parts.filter((part) => part.type === "reasoning").map((part) => part.text).join("")
  const calls = message.parts.filter((part) => part.type === "tool")
  if (calls.some((part) => !["completed", "error", "pending", "running"].includes(part.state?.status)
    || !part.state.input || typeof part.state.input !== "object" || Array.isArray(part.state.input)
    || part.state.time?.compacted || typeof part.callID !== "string" || typeof part.tool !== "string")) return
  const attachments = calls.flatMap((part) => part.state.status === "completed" ? part.state.attachments ?? [] : [])
  const images = attachments.map(compactionImage)
  if (images.some((image) => !image)) return
  const results = calls.map((part) => ({ role: "tool", tool_call_id: part.callID,
    content: part.state.status === "completed" ? part.state.output
      : ["pending", "running"].includes(part.state.status) ? "[Tool execution was interrupted]"
      : part.state.metadata?.interrupted === true && typeof part.state.metadata.output === "string" ? part.state.metadata.output : part.state.error }))
  if (results.some((result) => typeof result.content !== "string")) return
  const assistant = { role: "assistant", content: message.parts.filter((part) => part.type === "text"
    || differentModel && part.type === "reasoning" && part.text.trim()).map((part) => part.text).join("") }
  // The SDK's direct reasoning channel precedes tool_calls. Explicit runtime
  // interleaving uses provider options appended afterward, even when empty.
  if (!field && reasoning) assistant.reasoning_content = reasoning
  if (calls.length) assistant.tool_calls = calls.map((part) => ({ id: part.callID, type: "function", function: { name: part.tool, arguments: JSON.stringify(part.state.input) } }))
  if (field) assistant[field] = reasoning
  return [assistant, ...results, ...(images.length ? [{ role: "user", content: [{ type: "text", text: TOOL_MEDIA }, ...images] }] : [])]
}

function compactionImage(file) {
  if (!file?.mime?.startsWith("image/") || !/^data:image\/[a-z0-9.+-]+;base64,/i.test(file.url ?? "")) return
  return { type: "image_url", image_url: { url: file.url } }
}

// Validate the complete native envelope against the final selected head. Its
// labels are checked for drift here; they never establish generation authority.
function compactionInstruction(text, messages, prior) {
  if (typeof text !== "string" || !Array.isArray(messages)) return
  const serialized = messages.map((message) => {
    if (message.info.role === "user") return [
      ...message.parts.some((part) => part.type === "text" && !part.ignored && part.text) ? [`[User]: ${message.parts.filter((part) => part.type === "text" && !part.ignored).map((part) => part.text).filter(Boolean).join("\n")}`] : [],
      ...message.parts.filter((part) => part.type === "file").map((part) => `[Attached ${part.mime}: ${part.filename ?? "file"}]`),
    ].join("\n")
    return message.parts.flatMap((part) => {
      if (part.type === "text") return part.text ? [`[Assistant]: ${part.text}`] : []
      if (part.type === "reasoning") return part.text ? [`[Assistant reasoning]: ${part.text}`] : []
      if (part.type !== "tool") return []
      const call = `[Assistant tool call]: ${part.tool}(${JSON.stringify(part.state.input)})`
      if (part.state.status === "error") return [call, `[Tool error]: ${part.state.error}`]
      if (part.state.status !== "completed") return [call]
      const output = [part.state.output, ...(part.state.attachments ?? []).map((file) => `[Attached ${file.mime}: ${file.filename ?? "file"}]`)].join("\n")
      return [call, `[Tool result]: ${part.state.time?.compacted ? "[Old tool result content cleared]" : output.length <= 2000 ? output : `${output.slice(0, 2000)}\n[truncated]`}`]
    }).join("\n")
  }).filter(Boolean).join("\n\n")
  // Native appends this exact selected head after a custom prompt. The current
  // SDK generation and private frame establish authority; this checks its
  // envelope and extracts the original directive without interpreting it.
  const custom = serialized ? `${CUSTOM_HISTORY}${serialized}` : "\n\nThe following is the conversation history:"
  if (text.length > custom.length && text.endsWith(custom)) return { text: text.slice(0, -custom.length), custom: true }
  const prefix = `Here is the conversation so far:\n\n<conversation>\n${serialized}\n</conversation>\n\n`
  if (!text.startsWith(prefix)) return
  const instruction = text.slice(prefix.length)
  const expected = prior ? `${PRIOR_SUMMARY_SECTION}\n\n<prior-summary>\n${prior}\n</prior-summary>\n\n` : ANCHORED_SUMMARY_PROMPT
  return instruction.startsWith(expected) ? { text: instruction, custom: false } : undefined
}

async function compactionContext(client, options) {
  const controller = new AbortController()
  const timeout = new DOMException("The native summary identity lookup exceeded its deadline", "TimeoutError")
  const deadline = performance.now() + 2000
  const timer = setTimeout(() => controller.abort(timeout), 2000)
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal
  const check = () => {
    if (performance.now() >= deadline) controller.abort(timeout)
    signal.throwIfAborted()
  }
  // Never let a late lookup start another lookup or authorize dispatch (ownedWait).
  const request = (work) => ownedWait(signal, work, check)
  try {
    const current = async () => {
      const response = await request(() => client.session.messages({ path: { id: options.sessionID }, query: { directory: options.directory, limit: 8 }, signal }))
      if (response.error || !Array.isArray(response.data) || response.data.some((message) => message.info?.sessionID !== options.sessionID || !["user", "assistant"].includes(message.info.role))) return
      return response.data.findLast((message) => message.info?.role === "assistant")?.info
    }
    const assistant = await current()
    const matches = (info) => transcript.isSummary(info) && transcript.isRunning(info) && info.sessionID === options.sessionID
      && info.parentID === options.messageID && info.providerID === options.model.providerID && info.modelID === options.model.id && info.path?.cwd === options.directory
    if (!matches(assistant)) return
    const read = async (id) => {
      const response = await request(() => client.session.message({ path: { id: options.sessionID, messageID: id }, query: { directory: options.directory }, signal }))
      return !response.error && response.data?.info?.id === id && response.data.info.sessionID === options.sessionID ? response.data : undefined
    }
    const [parent, user, summary] = await Promise.all([read(options.messageID), options.prior ? read(options.prior.user) : undefined, options.prior ? read(options.prior.assistant) : undefined])
    if (!transcript.isCompactionUser(parent)) return
    if (options.prior && (!transcript.isCompactionUser(user) || !transcript.isSummary(summary?.info) || summary.info.parentID !== user.info.id
      || summary.info.error || summary.info.finish !== "stop" || !Number.isSafeInteger(summary.info.time?.completed) || summary.info.time.completed <= 0)) return
    const previous = summary?.parts?.filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text.trim()).filter(Boolean).join("\n\n").trim()
    if (options.prior && !previous) return
    const fresh = await current()
    if (!matches(fresh) || fresh.id !== assistant.id) return
    check()
    return { assistantID: assistant.id, parentID: parent.info.id, prior: user ? [user, summary] : [], previous }
  } finally {
    clearTimeout(timer)
    controller.abort(new DOMException("The native summary identity lookup finished", "AbortError"))
  }
}

// What NurelCode relies on in the active runtime (its profile decides the members read through a
// getter). `nurelcode runtime verify` checks a candidate against exactly this list.
export const EXPECTATIONS = {
  get eventStream() { return { method: "global.event", envelope: ["directory", "payload"], scope: CAPABILITIES.eventScope, events: Object.keys(SESSION_EVENTS) } },
  // serve: the flags a server that deletes sessions starts with (src/sessions.js), none of the user's plugins.
  cli: { version: ["--version"], run: ["--format", "--agent", "--session"], tui: ["--session", "--continue"], serve: ["--pure"] },
  get env() { return [...Object.keys(PRIVATE_ENV), "OPENCODE_CONFIG_CONTENT", DATABASE_VARIABLE, ...FOLDER_VARIABLES, BASH_TIMEOUT_VARIABLE, ...Object.values(SETTING_VARIABLES), ...CAPABILITIES.fastBoot ? [FAST_BOOT_VARIABLE] : []] },
  // taskResult: the tags the task tool's result wraps its child's answer in (src/task-plugin.js).
  output: { epilogue: Object.values(EPILOGUE), taskResult: [TASK_RESULT.open, TASK_RESULT.close] },
  get config() { return { providerOptions: Object.keys(providerTimeouts(1)) } },
  // NurelCode keys per-session records on this request header.
  get headers() { return [CAPABILITIES.sessionHeader] },
  // Every hook a plugin built with hooks() may return, and the events hooks() itself reads.
  hooks: Object.values(HOOK_KEYS),
  get events() { return [...(CAPABILITIES.disposedEvent ? [EVENTS.disposed] : []), ...Object.keys(SESSION_EVENTS)] },
  // The payload keys NurelCode reads, by hook as hooks() names them: what the runtime passes in,
  // and the output a hook changes. A tool's input is the context its execute() gets.
  payloads: {
    tools: { input: ["sessionID", "messageID", "agent", "abort", "metadata", "callID", "directory"] },
    beforeTool: { input: ["tool", "sessionID", "callID"], output: ["args"] },
    afterTool: { input: ["tool", "sessionID", "callID", "args"], output: ["title", "output", "metadata"] },
    userMessage: { input: ["sessionID", "agent", "model"], output: ["message", "parts"] },
    sampling: { input: ["sessionID", "agent", "model", "provider", "message"], output: ["temperature", "topP", "topK", "options"] },
    headers: { input: ["sessionID", "agent", "model", "provider", "message"], output: ["headers"] },
    rewriteHistory: { output: ["messages"] },
    rewriteSystem: { input: ["model"], output: ["system"] },
    onEvent: { input: ["event"] },
    describeTool: { input: ["toolID"], output: ["description"] },
  },
  // Requests a plugin sends through the runtime's own routes.
  routes: { writePart: `PATCH ${PART_ROUTE}`, replyPermission: `POST ${PERMISSION_REPLY_ROUTE}`, sessionStatus: "GET /session/status", deleteSession: "DELETE /session/{id}" },
  // What the plugin SDK gives for a session not there, which a launch's tidying takes as already deleted.
  sdkErrors: { missingSession: 404 },
  transcript: {
    summary: { role: "assistant", agent: transcript.summaryAgent, mode: transcript.summaryAgent, summary: true },
    compactionPart: { type: "compaction", auto: true },
    completed: { finish: "stop", minimumCompleted: 1 },
    continueText: CONTINUE_TEXT,
    stepLimitNotice: STEP_LIMIT_NOTICE,
    summaryPrompt: SUMMARY_PROMPT,
  },
  // C28, measured on the probe's turn: the request parameters NurelCode's plugins set under these
  // names (src/effort-plugin.js reasoningEffort, src/output-plugin.js maxOutputTokens) reach the
  // request, and the runtime lists the agents of its own that NurelCode tells apart from the user's.
  shapes: { effort: "high", maxOutputTokens: 1234, agents: [SUMMARY_AGENT, ...AUXILIARY_AGENTS] },
  // C29: the runtime's words NurelCode matches with nothing cheaper to measure them by, each found in
  // its binary: the notice it ends a turn at its step limit with (src/step-limit.js), the events
  // NurelCode's views and plugins listen for (EVENT_TYPES; 1.19 has no permission.updated, so that
  // one is not required), the OpenRouter provider package src/model-sync-plugin.js tells apart, the
  // Bash description's temporary folder sentence (TEMPORARY_FOLDER), and where a summary's input is
  // serialized, what its history is written with (compactionInstruction, transcript.conversationEntries)
  // and the key a marker keeps its tail under (hiddenTail, activeHistory).
  get words() {
    return { stepLimitNotice: STEP_LIMIT_NOTICE, events: [EVENT_TYPES.command, EVENT_TYPES.permissionAsked, EVENT_TYPES.fileEdited, EVENT_TYPES.fileUpdated],
      openrouter: "@openrouter/ai-sdk-provider",
      // What the TUI adapter listens for and calls beyond the API members C14 finds (src/engine/v1/tui.js):
      // the question ask, a terminal's end and its route, and the focused editor's and buffer's events.
      tui: ["question.asked", "pty.exited", "/pty/", "focused_editor", "content-changed"],
      temporaryFolder: "for temporary work outside the workspace. This directory has already been created, already exists, and is pre-approved for external directory access.",
      ...CAPABILITIES.compactionInput === "serialized" ? { history: [COMPACTION_QUESTION, TOOL_MEDIA, "[Assistant tool call]: ", "[Tool result]: ", "[Old tool result content cleared]", "tail_start_id"] } : {} }
  },
  // Required key sets of the SDK snapshots consumed by transcript readers. Extra
  // fields and new part families are allowed; C13 must still observe the named
  // running tool and completed compaction shapes, rather than a vacuous subset.
  stored: {
    message: { "info.id": "id", "info.sessionID": "id", "info.role": "id", "info.time.created": "timestamp", parts: "array" },
    user: { "info.agent": "id", "info.model.providerID": "id", "info.model.modelID": "id" },
    assistant: { "info.parentID": "id", "info.agent": "id", "info.mode": "id", "info.modelID": "id", "info.providerID": "id",
      "info.path.cwd": "id", "info.path.root": "id", "info.cost": "number", "info.tokens.input": "number", "info.tokens.output": "number",
      "info.tokens.reasoning": "number", "info.tokens.cache.read": "number", "info.tokens.cache.write": "number" },
    completed: { "info.time.completed": "timestamp", "info.finish": "id" },
    part: { id: "id", sessionID: "id", messageID: "id", type: "id" },
    text: { text: "string" },
    reasoning: { text: "string", "time.start": "timestamp" },
    file: { mime: "id", url: "id" },
    compaction: { auto: "boolean" },
    "step-finish": { reason: "id", cost: "number", "tokens.input": "number", "tokens.output": "number", "tokens.reasoning": "number",
      "tokens.cache.read": "number", "tokens.cache.write": "number" },
    tool: { tool: "id", callID: "id", "state.status": "id", "state.input": "object" },
    running: { "state.time.start": "timestamp" },
    metadata: { "state.title": "string", "state.metadata": "object" },
    completedTool: { "state.output": "string", "state.title": "string", "state.metadata": "object", "state.time.start": "timestamp", "state.time.end": "timestamp" },
    errorTool: { "state.error": "string", "state.time.start": "timestamp", "state.time.end": "timestamp" },
  },
  channel: {
    title: "NurelCode runtime channel probe", request: "NurelCode channel request ", command: "nurel.probe.channel:",
    toast: "NurelCode channel probe", toastType: "tui.toast.show", duration: 200, rounds: 2,
  },
  compaction: {
    agent: "probe-compaction",
    seedTool: "nurel_compaction_seed",
    agentPermissions: { "*": "deny", nurel_compaction_seed: "allow" },
    prompt: "Run the NurelCode automatic compaction probe.",
    summary: "NurelCode compaction probe summary: the seed completed; continue with the final reply.",
    reply: "NurelCode compaction continuation finished",
    system: "NurelCode compaction continuation system probe",
    promptTokens: 200000,
    get codecRequired() { return CAPABILITIES.compactionInput === "serialized" },
  },
  sessions: {
    agent: "probe-session-api",
    prompt: "Run the NurelCode session API probe.",
    reply: "NurelCode session API finished",
    permission: [{ permission: "*", pattern: "*", action: "deny" }, { permission: "todowrite", pattern: "*", action: "allow" }],
    agentPermissions: { "*": "deny", todowrite: "allow" },
    todo: { content: "Verify the session API", status: "pending", priority: "medium" },
  },
  failures: {
    aborted: { agent: "probe-failure-aborted", kind: "aborted" },
    overflow: { agent: "probe-failure-overflow", kind: "overflow" },
    api: { agent: "probe-failure-api", kind: "api", status: 500 },
    filtered: { agent: "probe-failure-filtered", kind: "filtered" },
  },
}

// C23's server half runs only in the existing TUI probe's private project. Hidden
// requests are refused before persistence/inference, as the Files panel's are.
export async function channelProbe(input, record, options) {
  const write = (entry) => record({ nonce: options.channel, pid: process.pid, ...entry })
  const seen = new Set()
  const pending = new Set()
  await write({ type: "channel-server-ready", parentPID: process.ppid })
  return hooks({
    directory: input.directory,
    configure: (config) => {
      config.provider[options.provider].options.fetch = async () => {
        await write({ type: "channel-inference" })
        return new Response(JSON.stringify({ error: { message: "The channel probe must not start inference", type: "invalid_request_error" } }),
          { status: 400, headers: { "content-type": "application/json" } })
      }
    },
    userMessage: async (hook, output) => {
      const text = output.parts?.filter((part) => part.type === "text").map((part) => part.text).join("")
      const challenges = Array.from({ length: EXPECTATIONS.channel.rounds }, (_, index) => `${options.channel}:${index + 1}`)
      const challenge = challenges.find((value) => text === EXPECTATIONS.channel.request + value)
      if (!challenge) return
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error("Channel server probe timed out")), options.timeoutMs ?? 3000)
      const signal = controller.signal
      const call = (operation) => duringWatch(Promise.resolve().then(() => { signal.throwIfAborted(); return operation() }), signal)
      pending.add(controller)
      try {
        if (seen.has(challenge) || challenges[seen.size] !== challenge) throw new Error("Channel request repeated or out of order")
        seen.add(challenge)
        const session = await call(() => input.client.session.get({ path: { id: hook.sessionID }, query: { directory: input.directory }, signal }))
        if (session?.error || !session?.data?.id || session.data.id !== hook.sessionID || session.data.directory !== input.directory
          || session.data.title !== `${EXPECTATIONS.channel.title} ${options.channel}`) throw new Error("Channel request has no bound hidden session")
        await write({ type: "channel-server-request", challenge, sessionID: hook.sessionID })
        const published = await call(() => input.client.tui.publish({ body: { type: EVENT_TYPES.command, properties: { command: EXPECTATIONS.channel.command + challenge } }, signal }))
        const toast = await call(() => input.client.tui.showToast({ body: { title: EXPECTATIONS.channel.toast, message: challenge, variant: "info", duration: EXPECTATIONS.channel.duration }, signal }))
        if (published?.error || published?.data !== true || toast?.error || toast?.data !== true) throw new Error("Channel publish or toast was not accepted")
        await write({ type: "channel-server-published", challenge, sessionID: hook.sessionID, accepted: true })
      } catch (error) {
        await write({ type: "channel-server-error", challenge, detail: error.message ?? String(error) })
      } finally {
        clearTimeout(timer)
        pending.delete(controller)
      }
      throw undefined
    },
    onDispose: async () => {
      for (const controller of pending) controller.abort(new Error("Channel server probe disposed"))
      await write({ type: "channel-server-disposed" })
    },
  })
}

// Capture C5's actual running SDK message while its tool still owns the context.
// This never prompts or aborts the root; a failed or stuck lookup is C13 evidence.
export async function captureStoredProbe(input, record, context, { timeoutMs = 3000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error("Stored probe timed out reading SDK messages")), timeoutMs)
  const signal = AbortSignal.any([controller.signal, ...context.signal ? [context.signal] : []])
  try {
    const response = await duringWatch(Promise.resolve().then(() => input.client.session.messages({ path: { id: context.sessionID }, query: { directory: input.directory }, signal })), signal)
    if (response?.error || !Array.isArray(response?.data)) throw new Error("Stored probe could not read its SDK messages")
    await record({ type: "stored-result", directory: input.directory, sessionID: context.sessionID, messageID: context.messageID, callID: context.callID, messages: response.data })
  } catch (error) {
    await record({ type: "stored-error", directory: input.directory, sessionID: context.sessionID, detail: error.message ?? String(error) })
  } finally { clearTimeout(timer) }
}

// C13's raw SDK shape validation stays beside the declarations and predicates it
// verifies. Its caller binds the two snapshots to the probe's actual sessions.
export function storedMessageShapes(running, compacted) {
  const problems = [storedSnapshotProblems(running, "tool"), storedSnapshotProblems(compacted, "compaction")].flat()
  if (problems.length) return { ok: false, detail: problems.join("; ") }
  const active = running.messages.find((message) => message.info.id === running.messageID)
  const tool = active?.parts.find((part) => part.type === "tool" && part.tool === "nurel_probe" && part.callID === running.callID && part.state.status === "running")
  const coverage = [
    ...!active || !transcript.isRunning(active.info) || !tool ? ["no bound running probe assistant/tool"] : storedFields(tool, EXPECTATIONS.stored.metadata, "running probe tool"),
    ...!running.messages.some((message) => message.info.role === "user" && message.parts.some((part) => part.type === "text" && part.synthetic !== true)) ? ["no ordinary stored user"] : [],
    ...!compacted.messages.some((message) => message.parts.some((part) => part.type === "tool" && part.state.status === "completed")) ? ["no completed stored tool"] : [],
    ...!compacted.messages.some((message) => transcript.isAutoCompaction(message)) ? ["no automatic stored compaction marker"] : [],
    ...!compacted.messages.some((message) => transcript.isSummary(message.info) && transcript.isComplete(message.info)) ? ["no completed stored summary"] : [],
    ...!compacted.messages.some((message) => transcript.isContinuation(message)) ? ["no stored synthetic continuation"] : [],
    ...!compacted.messages.some((message) => transcript.isFinished(message.info)) ? ["no finished stored assistant"] : [],
  ]
  return coverage.length ? { ok: false, detail: coverage.join("; ") }
    : { ok: true, detail: "SDK user/model, running/completed assistant, token/path/time and text/tool/compaction key sets; bound running tool, summary and continuation" }
}

function storedSnapshotProblems(snapshot, label) {
  if (!Array.isArray(snapshot?.messages) || !snapshot.messages.length) return [`${label}: no SDK messages`]
  const ids = new Set()
  const parts = new Set()
  const users = new Set(snapshot.messages.filter((message) => message?.info?.role === "user").map((message) => message.info.id))
  return snapshot.messages.flatMap((message, index) => {
    const name = `${label}[${index}]`
    const fields = storedFields(message, EXPECTATIONS.stored.message, name)
    if (fields.length) return fields
    const info = message.info
    const binding = [...info.sessionID !== snapshot.sessionID ? [`${name}: foreign message session`] : [],
      ...ids.has(info.id) ? [`${name}: repeated message ID`] : [],
      ...info.role === "assistant" && !users.has(info.parentID) ? [`${name}: foreign assistant parent`] : []]
    ids.add(info.id)
    if (!["user", "assistant"].includes(info.role)) return [...binding, `${name}: unknown message role`]
    return [...binding, ...storedFields(message, EXPECTATIONS.stored[info.role], name),
      ...info.role === "assistant" && info.time.completed !== undefined ? storedFields(message, EXPECTATIONS.stored.completed, name) : [],
      ...message.parts.flatMap((part, at) => {
        const field = `${name}.parts[${at}]`
        const required = storedFields(part, EXPECTATIONS.stored.part, field)
        if (required.length) return required
        const binding = [...part.sessionID !== snapshot.sessionID || part.messageID !== info.id ? [`${field}: foreign part binding`] : [],
          ...parts.has(part.id) ? [`${field}: repeated part ID`] : []]
        parts.add(part.id)
        const own = Object.hasOwn(EXPECTATIONS.stored, part.type) && ["text", "reasoning", "file", "compaction", "tool", "step-finish"].includes(part.type)
          ? storedFields(part, EXPECTATIONS.stored[part.type], field) : []
        if (part.type !== "tool" || own.length) return [...binding, ...own]
        if (!["pending", "running", "completed", "error"].includes(part.state.status)) return [...binding, `${field}: unknown tool state`]
        const state = { running: "running", completed: "completedTool", error: "errorTool" }[part.state.status]
        return [...binding, ...state ? storedFields(part, EXPECTATIONS.stored[state], field) : []]
      })]
  })
}

function storedFields(value, fields, label) {
  return Object.entries(fields).flatMap(([key, type]) => {
    const actual = key.split(".").reduce((current, field) => current?.[field], value)
    const valid = type === "array" ? Array.isArray(actual) : type === "object" ? actual !== null && typeof actual === "object" && !Array.isArray(actual)
      : type === "id" ? typeof actual === "string" && Boolean(actual)
        : type === "timestamp" ? Number.isSafeInteger(actual) && actual > 0
          : type === "number" ? typeof actual === "number" && Number.isFinite(actual) && actual >= 0 : typeof actual === type
    return valid ? [] : [`${label}.${key}: expected ${type}`]
  })
}

// The existing probe opens a second Instance in the same process. Its configure
// hook enables automatic compaction there while C11's root keeps it disabled for
// a terminal overflow. These adapter instances share only this private probe map.
const COMPACTION_PROBES = new Map()
const COMPACTION_PROBE_HEADER = "x-nurel-compaction-probe"
const COMPACTION_PROBE_AGENT_HEADER = "x-nurel-compaction-agent"

export function createCompactionProbe(input, record, options) {
  const expected = EXPECTATIONS.compaction
  const once = { ran: false }
  const current = () => input.directory === options.directory ? COMPACTION_PROBES.get(options.directory) : undefined
  return {
    configure(config) {
      if (input.directory !== options.directory) return
      const state = current()
      if (!state) throw new Error("Compaction probe Instance has no owning controller")
      config.compaction = { ...config.compaction, auto: true, prune: false }
      state.configured = true
    },
    model(model) { const state = current(); if (state) state.model = model },
    history(output) { const state = current(); if (state) state.history = structuredClone(output.messages) },
    async system(output) {
      const state = current()
      if (state?.phase !== "summarized") return
      output.system.push(expected.system)
      state.system = true
      await record({ type: "compaction-system", directory: options.directory, sessionID: state.sessionID })
    },
    headers(hook, output) {
      const state = current()
      if (state?.sessionID === hook.sessionID && [expected.agent, transcript.summaryAgent].includes(hook.agent)) {
        output.headers[COMPACTION_PROBE_HEADER] = state.sessionID
        output.headers[COMPACTION_PROBE_AGENT_HEADER] = hook.agent
      }
    },
    async respond(url, init = {}) {
      const state = current()
      const headers = new Headers(init.headers ?? (url instanceof Request ? url.headers : undefined))
      const sessionID = headers.get(COMPACTION_PROBE_HEADER)
      if (!state?.sessionID || sessionID !== state.sessionID) return
      if (!state.configured) throw new Error("Compaction probe did not configure automatic compaction in its separate Instance")
      const agent = headers.get(COMPACTION_PROBE_AGENT_HEADER)
      if (![expected.agent, transcript.summaryAgent].includes(agent)) throw new Error("Compaction probe request has no bound agent")
      const request = url instanceof Request ? await fetchInit(url, init) : init
      const body = JSON.parse(request.body)
      // The native agent identifies a summary even when its default prompt changes.
      // Session, phase, stored summary and continuation are independently checked.
      if (agent === transcript.summaryAgent) {
        if (state.phase !== "seeded") throw new Error("Compaction probe received a repeated or premature summary")
        if (!Array.isArray(body.messages) || !body.messages.length || body.tools?.length) throw new Error("Compaction probe summary has no history or still offers tools")
        state.phase = "summarized"
        await record({ type: "compaction-summary-request", directory: options.directory, sessionID })
        return sessionProbeResponse({ content: expected.summary })
      }
      if (["created", "warmed"].includes(state.phase)) {
        const warmed = state.phase === "warmed"
        if (warmed && !state.history?.some((message) => message.parts?.some((part) => part.type === "tool" && part.state?.status === "completed")))
          throw new Error("Compaction probe has no completed tool history for codec parity")
        const codec = transcript.messageCodec(state.model)
        const converted = codec && transcript.modelMessages(state.history, state.model)
        const parity = converted ? JSON.stringify([...body.messages.filter((message) => message.role === "system"), ...converted]) === JSON.stringify(body.messages) : null
        if (expected.codecRequired && (!codec || parity !== true)) throw new Error("Compaction probe normal wire differs from its declared message codec")
        if (!body.tools?.some((tool) => tool.function?.name === expected.seedTool)) throw new Error("Compaction probe seed tool is unavailable")
        state.phase = warmed ? "seeded" : "warmed"
        await record({ type: warmed ? "compaction-seed" : "compaction-warmup", directory: options.directory, sessionID, codec: codec ?? null, parity, toolPrefix: warmed })
        return sessionProbeResponse({ tool_calls: [{ index: 0, id: warmed ? "call_compaction_seed" : "call_compaction_warmup", type: "function", function: { name: expected.seedTool, arguments: "{}" } }] }, warmed ? expected.promptTokens : 100)
      }
      if (state.phase !== "summarized" || !state.system || !body.messages?.some((message) => message.role === "system" && typeof message.content === "string" && message.content.includes(expected.system)))
        throw new Error("Compaction probe did not continue with the rewritten system")
      state.phase = "continued"
      await record({ type: "compaction-continuation-request", directory: options.directory, sessionID })
      return sessionProbeResponse({ content: expected.reply })
    },
    async run(context) {
      if (once.ran) return
      once.ran = true
      const state = { phase: "creating", sessionID: undefined, configured: false, model: undefined, history: undefined, system: false, finished: false }
      const deadline = new AbortController()
      const timer = setTimeout(() => deadline.abort(new Error("Compaction probe timed out")), options.timeoutMs ?? 12000)
      const signal = AbortSignal.any([deadline.signal, ...context.signal ? [context.signal] : []])
      const call = async (operation) => {
        signal.throwIfAborted()
        const response = await duringWatch(Promise.resolve().then(operation), signal)
        signal.throwIfAborted()
        return response
      }
      const fail = (condition, message) => { if (!condition) throw new Error(`Compaction probe ${message}`) }
      try {
        fail(!COMPACTION_PROBES.has(options.directory), "already has a controller for its Instance")
        COMPACTION_PROBES.set(options.directory, state)
        await mkdir(options.directory, { recursive: true })
        const created = await call(() => input.client.session.create({ query: { directory: options.directory }, signal,
          body: { parentID: context.sessionID, title: "NurelCode automatic compaction probe", permission: [{ permission: "*", pattern: "*", action: "deny" },
            { permission: expected.seedTool, pattern: "*", action: "allow" }] } }))
        fail(!created?.error && typeof created?.data?.id === "string" && created.data.id && created.data.id !== context.sessionID
          && created.data.parentID === context.sessionID && created.data.directory === options.directory, "did not create its own bound child")
        state.sessionID = created.data.id
        state.phase = "created"
        await record({ type: "compaction-created", directory: options.directory, sessionID: state.sessionID, parentID: context.sessionID })
        const userID = messageID()
        const result = await call(() => input.client.session.prompt({ path: { id: state.sessionID }, query: { directory: options.directory }, signal,
          body: { agent: expected.agent, messageID: userID, parts: [{ type: "text", text: expected.prompt }] } }))
        fail(!result?.error && result?.data?.info?.sessionID === state.sessionID && transcript.isFinished(result.data.info)
          && probeTexts(result.data.parts) === expected.reply && state.phase === "continued", "returned without its completed continuation")
        state.finished = true
        const stored = await call(() => input.client.session.messages({ path: { id: state.sessionID }, query: { directory: options.directory }, signal }))
        fail(!stored?.error && Array.isArray(stored?.data) && stored.data.every((message) => message.info?.sessionID === state.sessionID
          && Array.isArray(message.parts) && message.parts.every((part) => part.sessionID === state.sessionID && part.messageID === message.info.id)), "returned unbound stored messages")
        const messages = stored.data
        const first = messages.find((message) => message.info.id === userID)
        const seeds = messages.filter((message) => message.info.parentID === userID && message.info.tokens?.input >= expected.promptTokens)
        const warmed = messages.filter((message) => message.info.parentID === userID && message.parts.some((part) => part.type === "tool" && part.callID === "call_compaction_warmup" && part.state?.status === "completed"))
        const markers = messages.filter(transcript.isCompactionUser)
        const summaries = messages.filter((message) => transcript.isSummary(message.info))
        const continued = messages.filter(transcript.isContinuation)
        const final = messages.find((message) => message.info.id === result.data.info.id)
        fail(first?.info?.role === "user" && probeTexts(first.parts) === expected.prompt && seeds.length === 1 && transcript.isComplete(seeds[0].info)
          && warmed.length === 1 && transcript.isComplete(warmed[0].info) && markers.length === 1 && transcript.isAutoCompaction(markers[0]) && summaries.length === 1 && summaries[0].info.parentID === markers[0].info.id
          && transcript.isComplete(summaries[0].info) && summaries[0].info.finish === "stop" && !transcript.failure(summaries[0].info)
          && probeTexts(summaries[0].parts) === expected.summary && continued.length === 1 && final?.info?.parentID === continued[0].info.id
          && transcript.isFinished(final.info) && probeTexts(final.parts) === expected.reply, "stored markers, summary or continuation differ from the transcript contract")
        const order = [first, warmed[0], seeds[0], markers[0], summaries[0], continued[0], final].map((message) => messages.indexOf(message))
        fail(order.every((index, at) => at === 0 || index > order[at - 1]), "stored its compaction out of order")
        await record({ type: "compaction-result", directory: options.directory, sessionID: state.sessionID, messages })
      } catch (error) {
        await record({ type: "compaction-error", directory: options.directory, detail: error.message ?? String(error) })
      } finally {
        clearTimeout(timer)
        if (state.sessionID && !state.finished)
          await withTimeout(2000, (cleanup) => duringWatch(Promise.resolve().then(() => input.client.session.abort({ path: { id: state.sessionID }, query: { directory: options.directory }, signal: cleanup })), cleanup)).catch(() => undefined)
        if (COMPACTION_PROBES.get(options.directory) === state) COMPACTION_PROBES.delete(options.directory)
      }
    },
  }
}

// C28 on the probe's own turn (src/runtime-verify.js turnShapes), as neutral records: sampling sets the
// request parameters src/effort-plugin.js and src/output-plugin.js set, under their names, and notes
// whether the hook names the turn's message (src/user-waiting-plugin.js); history notes whether its
// first message names its session (src/resume-plugin.js); event says of a runtime event whether it is
// a streamed text piece (transcript.streamedText) or a session going idle (src/cut-off-plugin.js); run,
// in the probe's tool, reads the agents the runtime lists, a page of the turn's messages with its
// cursor (transcript.messagePage), and a message sent twice under one message id and part id, as the
// cut-off recovery sends its continue again, which the second replaces.
export function createShapesProbe(input, record) {
  const query = { directory: input.directory }
  const expected = EXPECTATIONS.shapes
  return {
    async sampling(hook, output) {
      output.options = { ...output.options, reasoningEffort: expected.effort }
      output.maxOutputTokens = expected.maxOutputTokens
      await record({ type: "sampling", messageID: typeof hook.message?.id === "string" })
    },
    history: (output) => record({ type: "history", sessionID: typeof output.messages?.[0]?.info?.sessionID === "string" }),
    event(raw) {
      const current = event(raw)
      return { ...transcript.streamedText(raw)?.delta !== undefined ? { delta: true } : {}, ...current?.kind === EVENTS.status && current.status?.type === "idle" ? { idle: true } : {} }
    },
    async run({ sessionID }) {
      const agents = await input.client.app.agents({ query }).then((reply) => (reply.data ?? []).map((agent) => agent.name), () => [])
      const page = await transcript.messagePage(input.client, { sessionID, directory: input.directory, limit: 1 }).catch(() => undefined)
      const session = await input.client.session.create({ query, body: { title: "NurelCode probe: a message sent again" } }).then((reply) => reply.data?.id, () => undefined)
      const sent = { messageID: messageID(), partID: partID() }
      const send = (text) => input.client.session.promptAsync({ path: { id: session }, query, body: { agent: "probe", noReply: true, messageID: sent.messageID,
        parts: [{ id: sent.partID, ...transcript.textPart(text) }] } })
      const stored = async (text, deadline) => {
        const message = await transcript.message(input.client, { sessionID: session, directory: input.directory, messageID: sent.messageID }).catch(() => undefined)
        if (message?.parts.some((part) => part.text === text) || Date.now() > deadline) return message
        await timers.setTimeout(100)
        return stored(text, deadline)
      }
      const first = session && await send("first").then(() => stored("first", Date.now() + 5000), () => undefined)
      const second = first && await send("second").then(() => stored("second", Date.now() + 5000), () => undefined)
      await record({ type: "shapes", agents, cursor: Boolean(page?.before), page: page?.messages.length,
        replaced: second?.parts.map((part) => ({ id: part.id === sent.partID, text: part.text })) })
    },
  }
}

// C22 uses one child of the existing probe. The adapter owns the SDK shapes,
// permission rules, message identifiers and provider protocol; records are neutral
// observations for runtime-verify's grader, never a second candidate process.
export function createSessionProbe(input, record, options = {}) {
  const state = { ran: false, sessionID: undefined, userID: undefined, finished: false, requests: 0 }
  const expected = EXPECTATIONS.sessions
  return {
    headers(hook, output) {
      if (hook.agent === expected.agent && hook.sessionID === state.sessionID)
        output.headers[SESSION_PROBE_HEADER] = state.sessionID
    },
    async respond(url, init = {}) {
      const sessionID = new Headers(init.headers ?? (url instanceof Request ? url.headers : undefined)).get(SESSION_PROBE_HEADER)
      if (!state.sessionID || sessionID !== state.sessionID) return
      const request = url instanceof Request ? await fetchInit(url, init) : init
      const body = JSON.parse(request.body)
      const look = (signal) => duringWatch(input.client.session.status({ query: { directory: input.directory }, signal }), signal)
      const status = await (request.signal ? look(request.signal) : withTimeout(2000, look))
      if (status?.error || status?.data?.[sessionID]?.type !== "busy") throw new Error("Session API probe did not observe its generating child as busy")
      await record({ type: "session-api-busy", sessionID })
      const tools = (body.messages ?? []).filter((message) => message.role === "tool")
      if (!tools.length && body.tools?.some((tool) => tool.function?.name === "todowrite")) {
        if (++state.requests > 1) throw new Error("Session API probe repeated its todo request without a result")
        return sessionProbeResponse({ tool_calls: [{ index: 0, id: "call_session_todo", type: "function", function: { name: "todowrite",
          arguments: JSON.stringify({ todos: [{ id: "probe-session-todo", ...expected.todo }] }) } }] })
      }
      return sessionProbeResponse({ content: expected.reply })
    },
    async run(context) {
      if (state.ran) return
      state.ran = true
      const deadline = new AbortController()
      const timer = setTimeout(() => deadline.abort(new Error("Session API probe timed out")), options.timeoutMs ?? 10000)
      const signal = AbortSignal.any([deadline.signal, ...context.signal ? [context.signal] : []])
      const call = async (operation) => {
        signal.throwIfAborted()
        const response = await duringWatch(Promise.resolve().then(operation), signal)
        signal.throwIfAborted()
        return response
      }
      const fail = (condition, message) => { if (!condition) throw new Error(`Session API probe ${message}`) }
      try {
        const created = await call(() => input.client.session.create({ query: { directory: input.directory }, signal,
          body: { parentID: context.sessionID, title: "NurelCode session API probe", permission: expected.permission } }))
        fail(!created?.error && typeof created?.data?.id === "string" && created.data.id && created.data.id !== context.sessionID
          && created.data.parentID === context.sessionID && created.data.directory === input.directory, "did not create its own bound child")
        state.sessionID = created.data.id
        await record({ type: "session-api-created", sessionID: state.sessionID, parentID: context.sessionID, directory: input.directory })
        const saved = await call(() => input.client.session.get({ path: { id: state.sessionID }, query: { directory: input.directory }, signal }))
        fail(!saved?.error && saved?.data?.id === state.sessionID && saved.data.parentID === context.sessionID && saved.data.directory === input.directory
          && sameProbeRules(saved.data.permission, expected.permission), "did not retain its creation permissions")
        await record({ type: "session-api-permissions", sessionID: state.sessionID })
        state.userID = messageID()
        const result = await call(() => input.client.session.prompt({ path: { id: state.sessionID }, query: { directory: input.directory }, signal,
          body: { agent: expected.agent, messageID: state.userID, parts: [{ type: "text", text: expected.prompt }] } }))
        fail(!result?.error && result?.data?.info?.sessionID === state.sessionID && result.data.info.parentID === state.userID
          && transcript.isComplete(result.data.info) && !transcript.failure(result.data.info)
          && probeTexts(result.data.parts) === expected.reply, "returned no bound completed reply to its caller message")
        state.finished = true
        const messages = await call(() => input.client.session.messages({ path: { id: state.sessionID }, query: { directory: input.directory }, signal }))
        fail(!messages?.error && Array.isArray(messages?.data), "could not read its stored messages")
        const users = messages.data.filter((message) => message.info?.role === "user")
        fail(users.length === 1 && users[0].info.id === state.userID && users[0].info.sessionID === state.sessionID
          && probeTexts(users[0].parts) === expected.prompt, "did not store the caller's exact user message ID")
        const stored = messages.data.find((message) => message.info?.id === result.data.info.id)
        fail(stored?.info?.sessionID === state.sessionID && stored.info.parentID === state.userID && transcript.isComplete(stored.info)
          && !transcript.failure(stored.info) && probeTexts(stored.parts) === expected.reply, "did not persist its completed reply")
        await record({ type: "session-api-prompt", sessionID: state.sessionID, userID: state.userID })
        const todos = await call(() => input.client.session.todo({ path: { id: state.sessionID }, query: { directory: input.directory }, signal }))
        fail(!todos?.error && Array.isArray(todos?.data) && todos.data.length === 1
          && Object.entries(expected.todo).every(([key, value]) => todos.data[0]?.[key] === value), "did not return the written todo")
        await record({ type: "session-api-todo", sessionID: state.sessionID })
        const forked = await call(() => input.client.session.fork({ path: { id: state.sessionID }, query: { directory: input.directory }, body: {}, signal }))
        fail(!forked?.error && typeof forked?.data?.id === "string" && forked.data.id && ![context.sessionID, state.sessionID].includes(forked.data.id)
          && forked.data.directory === input.directory, "did not create a distinct fork in its directory")
        const copied = await call(() => input.client.session.messages({ path: { id: forked.data.id }, query: { directory: input.directory }, signal }))
        const source = probeConversation(messages.data, state.sessionID)
        // Forks mint new IDs. Compare roles and complete part contents while binding every
        // returned message to the newly created fork, never to the source session.
        fail(!copied?.error && Array.isArray(copied?.data) && copied.data.length === messages.data.length
          && source && isDeepStrictEqual(probeConversation(copied.data, forked.data.id), source), "lost or substituted its fork's conversation")
        const original = await call(() => input.client.session.messages({ path: { id: state.sessionID }, query: { directory: input.directory }, signal }))
        fail(!original?.error && isDeepStrictEqual(original?.data, messages.data), "changed its source while forking")
        await record({ type: "session-api-fork", sessionID: state.sessionID, forkID: forked.data.id })
        const status = await call(() => input.client.session.status({ query: { directory: input.directory }, signal }))
        fail(!status?.error && status?.data && typeof status.data === "object" && !Array.isArray(status.data)
          && (!status.data[state.sessionID] || status.data[state.sessionID].type === "idle"), "returned before its child stopped generating")
        await record({ type: "session-api-idle", sessionID: state.sessionID })
      } catch (error) {
        await record({ type: "session-api-error", detail: error.message ?? String(error) })
      } finally {
        clearTimeout(timer)
        if (state.sessionID && !state.finished)
          await withTimeout(2000, (cleanup) => duringWatch(Promise.resolve().then(() => input.client.session.abort({ path: { id: state.sessionID }, query: { directory: input.directory }, signal: cleanup })), cleanup)).catch(() => undefined)
      }
    },
  }
}

const SESSION_PROBE_HEADER = "x-nurel-session-probe"

function sameProbeRules(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length && actual.every((rule, index) =>
    ["permission", "pattern", "action"].every((key) => rule?.[key] === expected[index][key]))
}

function probeTexts(parts) {
  return (parts ?? []).filter((part) => part.type === "text" && !part.synthetic).map((part) => part.text).join("\n")
}

function probeConversation(messages, sessionID) {
  if (messages.some((message) => message.info?.sessionID !== sessionID || (typeof message.info.id !== "string" || !message.info.id) || !Array.isArray(message.parts)
    || message.parts.some((part) => part.sessionID !== sessionID || part.messageID !== message.info.id))) return
  return messages.map((message) => ({ role: message.info.role, parts: message.parts.map((part) =>
    Object.fromEntries(Object.entries(part).filter(([key]) => !["id", "sessionID", "messageID"].includes(key)))) }))
}

function sessionProbeResponse(delta, promptTokens = 100) {
  return new Response(`data: ${JSON.stringify({ id: "session-probe", object: "chat.completion.chunk", choices: [{ index: 0,
    delta: { role: "assistant", ...delta }, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: promptTokens, completion_tokens: 10, total_tokens: promptTokens + 10 } })}\n\ndata: [DONE]\n\n`,
  { headers: { "content-type": "text/event-stream" } })
}

// C11 runs inside the existing server probe, using child sessions on the same scripted
// provider. SDK payloads, native parts and the abort route belong to this adapter too.
export function createFailureProbe(input, record, options = {}) {
  const targets = new Map()
  const aborts = new Map()
  const text = new Map()
  const state = { ran: false }
  return {
    headers(hook, output) {
      const mode = Object.keys(EXPECTATIONS.failures).find((name) => EXPECTATIONS.failures[name].agent === hook.agent)
      if (mode) {
        output.headers[FAILURE_HEADER] = mode
        output.headers[FAILURE_SESSION_HEADER] = hook.sessionID
      }
    },
    async respond(url, init = {}) {
      const headers = new Headers(init.headers ?? (url instanceof Request ? url.headers : undefined))
      const mode = headers.get(FAILURE_HEADER)
      if (!Object.hasOwn(EXPECTATIONS.failures, mode ?? "")) return
      await record({ type: "failure-request", case: mode, sessionID: headers.get(FAILURE_SESSION_HEADER), status: mode === "overflow" ? 400 : mode === "api" ? 500 : 200 })
      return failureResponse(mode, init.signal ?? (url instanceof Request ? url.signal : undefined))
    },
    async onEvent(raw) {
      const current = event(raw.event)
      const part = current?.kind === EVENTS.partUpdated ? current.part : undefined
      // 1.19 announces an empty part, then streams deltas; a full updated text
      // appears only when the stream ends. Keep this probe-only: subscribing all
      // session watchers to token deltas would add work to every streaming turn.
      const delta = raw.event?.type === "message.part.delta" ? raw.event.properties : undefined
      const sessionID = part?.sessionID ?? delta?.sessionID
      const messageID = part?.messageID ?? delta?.messageID
      const partID = part?.id ?? delta?.partID
      if (targets.get(sessionID) !== "aborted" || aborts.has(sessionID)
        || ![sessionID, messageID, partID].every((id) => typeof id === "string" && id.length > 0 && id.length <= 200)) return
      const key = `${sessionID}\0${messageID}\0${partID}`
      if (part) {
        text.delete(key)
        if (part.type !== "text" || typeof part.text !== "string" || text.size >= 32) return
        text.set(key, part.text.slice(0, FAILURE_TEXT.length))
      }
      if (delta) {
        if (delta.field !== "text" || typeof delta.delta !== "string" || !text.has(key)) return
        // Only the marker prefix is retained, for at most 32 announced parts.
        text.set(key, (text.get(key) + delta.delta.slice(0, FAILURE_TEXT.length)).slice(0, FAILURE_TEXT.length))
      }
      if (text.get(key) !== FAILURE_TEXT) return
      // An abort may wait for the prompt loop to settle. The event hook must
      // return first; run() joins this bounded acknowledgement before grading.
      aborts.set(sessionID, Promise.resolve().then(async () => {
        await record({ type: "failure-output", case: "aborted", sessionID, messageID, partID, via: delta ? "delta" : "updated" })
        const deadline = new AbortController()
        const timer = setTimeout(() => deadline.abort(new Error("Failure probe abort acknowledgement timed out")), options.abortTimeoutMs ?? 2000)
        const signal = deadline.signal
        try {
          await duringWatch(Promise.resolve().then(() => input.client.session.abort({ path: { id: sessionID }, query: { directory: input.directory }, signal })), signal)
            .then((response) => record({ type: "failure-abort", case: "aborted", sessionID, accepted: !response?.error && response?.data === true }),
              (error) => record({ type: "failure-probe-error", case: "aborted", detail: error.message ?? String(error) }))
        } finally { clearTimeout(timer) }
      }))
    },
    async run(context) {
      if (state.ran) return
      state.ran = true
      for (const [mode, expected] of Object.entries(EXPECTATIONS.failures)) {
        const deadline = new AbortController()
        const timer = setTimeout(() => deadline.abort(new Error(`Failure probe ${mode} timed out`)), options.timeoutMs ?? 8000)
        const signal = AbortSignal.any([deadline.signal, ...context.signal ? [context.signal] : []])
        const owned = { sessionID: undefined, finished: false }
        try {
          signal.throwIfAborted()
          const created = await duringWatch(input.client.session.create({ query: { directory: input.directory },
            body: { parentID: context.sessionID, title: `NurelCode failure probe: ${mode}` }, signal }), signal)
          signal.throwIfAborted()
          if (created?.error || typeof created?.data?.id !== "string" || !created.data.id || created.data.id === context.sessionID || targets.has(created.data.id)
            || created.data.parentID !== context.sessionID || created.data.directory !== input.directory)
            throw new Error(`Failure probe ${mode} did not create its own child session`)
          owned.sessionID = created.data.id
          targets.set(owned.sessionID, mode)
          await record({ type: "failure-target", case: mode, sessionID: owned.sessionID, parentID: context.sessionID })
          const response = await duringWatch(input.client.session.prompt({ path: { id: owned.sessionID }, query: { directory: input.directory },
            body: { agent: expected.agent, parts: [{ type: "text", text: `Run the NurelCode failure probe: ${mode}.` }] }, signal }), signal)
          signal.throwIfAborted()
          await duringWatch(aborts.get(owned.sessionID), signal)
          signal.throwIfAborted()
          if (response?.error || response?.data?.info?.sessionID !== owned.sessionID || !transcript.isComplete(response?.data?.info)
            || typeof response.data.info.id !== "string" || !response.data.info.id) throw new Error(`Failure probe ${mode} returned no bound completed assistant`)
          owned.finished = true
          await record({ type: "failure-result", case: mode, sessionID: owned.sessionID, info: response.data.info })
        } catch (error) {
          await record({ type: "failure-probe-error", case: mode, detail: error.message ?? String(error) })
        } finally {
          clearTimeout(timer)
          targets.delete(owned.sessionID)
          await aborts.get(owned.sessionID)
          aborts.delete(owned.sessionID)
          for (const key of text.keys()) if (key.startsWith(`${owned.sessionID}\0`)) text.delete(key)
          if (owned.sessionID && !owned.finished)
            await withTimeout(2000, (cleanup) => duringWatch(Promise.resolve().then(() => input.client.session.abort({ path: { id: owned.sessionID }, query: { directory: input.directory }, signal: cleanup })), cleanup))
              .catch(() => undefined)
        }
      }
    },
  }
}

const FAILURE_HEADER = "x-nurel-failure-probe"
const FAILURE_SESSION_HEADER = "x-nurel-failure-session"
const FAILURE_TEXT = "NurelCode failure probe output"

function failureResponse(mode, signal) {
  if (mode === "overflow" || mode === "api") return Response.json({ error: { message: mode === "overflow"
    ? "the request exceeds the available context size, try increasing it" : "NurelCode probe server error", type: mode === "overflow" ? "exceed_context_size_error" : "server_error" } },
  { status: mode === "overflow" ? 400 : 500, headers: { "retry-after-ms": "1" } })
  const bytes = new TextEncoder().encode(`data: ${JSON.stringify({ id: "failure-probe", object: "chat.completion.chunk", choices: [{ index: 0,
    delta: { role: "assistant", content: mode === "aborted" ? FAILURE_TEXT : "" }, finish_reason: mode === "filtered" ? "content_filter" : null }] })}\n\n`)
  if (mode === "filtered") return new Response(new TextDecoder().decode(bytes) + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
  const state = { controller: undefined }
  const aborted = () => state.controller?.error(signal.reason ?? new DOMException("Aborted", "AbortError"))
  return new Response(new ReadableStream({
    start(controller) {
      state.controller = controller
      controller.enqueue(bytes)
      if (signal?.aborted) aborted()
      else signal?.addEventListener("abort", aborted, { once: true })
    },
    cancel() { signal?.removeEventListener("abort", aborted) },
  }), { headers: { "content-type": "text/event-stream" } })
}

// A backend may pass a Request instead of URL + init. Read its effective options
// once so every provider wrapper sees the same JSON and can resend that body.
// Other payloads keep their byte stream; forwarding it explicitly needs duplex
// on Node after the Request constructor transfers the original body's ownership.
export async function fetchInit(input, init = {}) {
  if (!(input instanceof Request)) return init
  // Inner wrappers already have the complete overrides; avoid encoding and
  // decoding a large prompt again at every layer.
  if (init.method === "POST" && typeof init.body === "string" && init.headers instanceof Headers && init.signal instanceof AbortSignal) {
    init.signal.throwIfAborted()
    return init
  }
  const request = new Request(input, init)
  const options = { ...init, method: request.method, headers: request.headers, signal: request.signal }
  if (request.body === null) return options
  const json = request.method === "POST" && /\/(?:chat\/completions|completions|messages)$/.test(new URL(request.url).pathname)
  // The signal must also stop a JSON producer still filling the request body.
  return { ...options, body: json
    ? await new Response(request.body.pipeThrough(new TransformStream(), { signal: request.signal })).text()
    : request.body, ...(json ? {} : { duplex: "half" }) }
}

// A provider request body (the runtime's chat JSON) with text NurelCode adds after its history: in
// the trailing user message when there is one, since some chat templates refuse two user messages
// in a row, and otherwise as a user message of its own.
export function withUserText(body, text) {
  const tail = body.messages?.at(-1)
  if (tail?.role !== "user") return { ...body, messages: [...body.messages ?? [], { role: "user", content: text }] }
  return { ...body, messages: [...body.messages.slice(0, -1), { ...tail, content: Array.isArray(tail.content) ? [...tail.content, { type: "text", text }] : `${tail.content ?? ""}\n\n${text}` }] }
}

// The provider identity that partitions cache/timing state; not admission authority.
// Callers keep their existing validation policy and pass normalized Headers.
export function requestSession(headers) {
  return headers.get(CAPABILITIES.sessionHeader)
}

// The runtime's pending provider retry, measured on both supported profiles.
// Invalid or absent attempt counts provide no evidence for a retry decision.
export function retryStatus(status) {
  if (status?.type !== "retry" || !Number.isSafeInteger(status.attempt) || status.attempt < 1) return null
  return { attempt: status.attempt, message: typeof status.message === "string" ? status.message.slice(0, 300) : "Server request failed",
    nextAt: Number.isSafeInteger(status.next) && status.next > 0 ? status.next : null }
}

// Besides the session's own header, x-parent-session-id stays as the runtime sends it;
// any other session identifier the runtime adds is stripped from requests.
const PARENT_HEADER = "x-parent-session-id"

// The session that started the requesting one (a subagent's parent); undefined for a session the
// user started.
export function requestParent(headers) {
  return headers.get(PARENT_HEADER) ?? undefined
}

// The runtime settings the user chose in their own environment; undefined where they chose nothing.
export function runtimeSettings(env) {
  return {
    tuiConfig: env[SETTING_VARIABLES.tuiConfig] || undefined,
    ...Object.fromEntries(SWITCHES.map((name) => [name, env[SETTING_VARIABLES[name]] === undefined ? undefined : !["true", "1"].includes(env[SETTING_VARIABLES[name]].toLowerCase())])),
  }
}

/**
 * The environment a runtime process starts with: `base` (already private) plus the runtime's
 * own variables. `projectConfig` and `externalSkills` turn their feature on or off; undefined
 * leaves whatever `base` says. `failures` names the file where plugins note refusals the runtime
 * hides (refusals()). `startup` names the launch's startup timeline (src/startup.js), which only
 * the runtime a launch starts writes to. `fastBoot` lets its terminal UI draw before the runtime has
 * answered its first requests, on a runtime that can (CAPABILITIES.fastBoot). The runtime keeps its
 * sessions in the database runtimeDatabase(base) names active. With `ownFolders` it keeps what it
 * remembers and reads its global configuration in NurelCode's folders (runtimeFolders(base).own),
 * never the shared ones, and its data and cache in the ones runtimeFolders(base) names active; the
 * user's own folders come back once NurelCode's plugins load (restoreUserFolders).
 * @param {Record<string, string | undefined>} base
 * @param {{ cwd: string, config?: object, tuiConfig?: string, projectConfig?: boolean, externalSkills?: boolean, failures?: string, startup?: string, fastBoot?: boolean, ownFolders?: boolean }} options
 */
export function runtimeEnv(base, options) {
  if (!options.cwd) throw new Error("A runtime process needs its working directory")
  const database = runtimeDatabase(base)
  const own = database !== undefined && database.active === database.own
  // The runtime opens its database file but does not create the folder it is in.
  if (own) mkdirSync(path.dirname(database.own), { recursive: true, mode: 0o700 })
  const folders = options.ownFolders ? runtimeFolders(base) : undefined
  const ownData = folders !== undefined && folders.data.active === folders.data.own
  return {
    // A version inherited from another runtime process names that runtime, not this one; so do
    // its startup timeline and the launchers it ends with. Its database follows this process's home.
    ...Object.fromEntries(Object.entries(base).filter(([name]) => ![VERSION_VARIABLE, STARTUP_VARIABLE, LAUNCHER_VARIABLE, RELAUNCH_VARIABLE, DATABASE_VARIABLE, USER_FOLDERS_VARIABLE].includes(name))),
    // On its own data folder the runtime would look for its database there: it is named either way.
    ...(database && (own || ownData) ? { [DATABASE_VARIABLE]: database.active } : {}),
    ...(folders ? {
      XDG_STATE_HOME: path.dirname(folders.state.own), XDG_CONFIG_HOME: path.dirname(folders.config.own),
      ...(ownData ? { XDG_DATA_HOME: path.dirname(folders.data.own), XDG_CACHE_HOME: path.dirname(folders.cache.own) } : {}),
      [USER_FOLDERS_VARIABLE]: JSON.stringify(Object.fromEntries(FOLDER_VARIABLES.map((name) => [name, base[name] ?? null]))),
    } : {}),
    ...(options.startup ? { [STARTUP_VARIABLE]: options.startup } : {}),
    ...(options.launchers ? { [LAUNCHER_VARIABLE]: options.launchers } : {}),
    ...(options.fastBoot && CAPABILITIES.fastBoot ? { [FAST_BOOT_VARIABLE]: "1" } : {}),
    // The plugins this runtime loads run on the profile the launcher chose (useRuntime).
    ...(CAPABILITIES.version ? { [VERSION_VARIABLE]: CAPABILITIES.version } : {}),
    ...(options.failures ? { [FAILURES_VARIABLE]: options.failures } : {}),
    ...(options.config ? { OPENCODE_CONFIG_CONTENT: JSON.stringify(options.config) } : {}),
    // NurelCode's TUI plugin owns the terminal title; the native writer would overwrite it after session sync.
    ...(options.tuiConfig ? { [SETTING_VARIABLES.tuiConfig]: options.tuiConfig, [SETTING_VARIABLES.terminalTitle]: "true" } : {}),
    ...Object.fromEntries(["projectConfig", "externalSkills"].filter((name) => options[name] !== undefined).map((name) => [SETTING_VARIABLES[name], String(!options[name])])),
    // 1.19's `run` opens the project $PWD names, not its working directory. Here PWD is merely correct.
    PWD: options.cwd,
    // The runtime's npm launcher is a Node script (#!/usr/bin/env node): the Node.js running NurelCode
    // comes first on PATH, so a shell where nvm has not put node on PATH yet still starts it.
    PATH: withNodeFirst(base.PATH),
  }
}

// The configuration a runtime process loads into each Instance it starts: runtimeEnv hands it over in
// OPENCODE_CONFIG_CONTENT, which the runtime reads again whenever it starts an Instance (measured on
// 1.4.3 and 1.19.3). Inside a runtime process, reloadInstance makes `config` that configuration and
// disposes `directory`'s Instance through the runtime's own route; the runtime starts it again on its
// next request, every plugin on the new configuration, and its terminal UI fetches the agents,
// providers and configuration again on the same session. Without `config` the Instance starts again
// on the configuration it has. Disposal ends the Instance's running turns, so a caller reloads only
// while none runs, and passes options.idle for disposeInstance to ask again just before the request
// goes. Resolves what disposeInstance does: on false the Instance runs on the configuration it had,
// and the process's configuration (which any Instance starting later reads) is that one again.
export const loadedConfig = () => process.env.OPENCODE_CONFIG_CONTENT

export function reloadInstance(client, directory, config, options) {
  const previous = process.env.OPENCODE_CONFIG_CONTENT
  if (config) process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
  // Never rejects, as disposeInstance never does: a caller with nothing to do on false may let it go.
  return disposeInstance(client, directory, options).then((disposed) => {
    if (disposed || !config) return disposed
    if (previous === undefined) delete process.env.OPENCODE_CONFIG_CONTENT
    if (previous !== undefined) process.env.OPENCODE_CONFIG_CONTENT = previous
    return false
  })
}

// A dispose route that never answers holds a retirement up no longer than this; its checkout then stays.
export const DISPOSE_WAIT_MS = 10000
export const DISPOSE_QUIET_MS = 500
let disposals = Promise.resolve()
// The route's requests still unanswered, by directory.
const pending = new Map()

// Disposes `directory`'s Instance through the runtime's own route, with its plugins (their onDispose
// runs), file watcher, caches and services. The runtime never disposes an Instance by itself (1.19.4
// keeps each one until the process ends), so the Instance of a checkout that is gone holds all of it
// for nothing. The route loads the Instance it disposes, starting one that is not running, so a
// caller disposes only an Instance it knows runs.
// Resolves true, and never rejects, once the route answered (a refusal too) and DISPOSE_QUIET_MS more
// passed; false after DISPOSE_WAIT_MS while it, or an earlier disposal, is still unanswered. A caller
// changes the checkout on disk (git worktree remove or move) only after true, as the runtime's own
// worktree removal disposes before it removes; after false it leaves the checkout as it is. The
// route's disposal closes the Instance's location services (or leaves that to the end of a request
// still holding them), destroying its native file search (1.19.4's fff), whose watcher stops with it;
// its git status thread has no stop of its own and no join NurelCode can wait on, so one inside
// libgit2 then may run on: the quiet time is a margin for it, not a proof that it ended. Disposals run
// one at a time; a request that lost to the bound is not cancelled, so it stays pending, and no later
// disposal sends its own request (or answers true) before it was answered, so no two disposals run
// together and no checkout changes while one may still be running. send: false only waits for what is
// pending: a retry of a retirement whose request already went must not ask again, as the route would
// start the ended Instance anew only to dispose it. `idle`, when given, is asked last, in the queue
// just before the request would go, as a turn submitted since the caller looked would be ended: when
// it answers false, fails or outlasts the bound, nothing is sent and the disposal resolves false.
export function disposeInstance(client, directory, { waitMs = DISPOSE_WAIT_MS, send = true, idle } = {}) {
  disposals = disposals.then(async () => {
    // From a timer, never inside the Instance's own request handling: disposal ends its plugins too.
    await timers.setTimeout(0)
    const bound = new AbortController()
    const expired = timers.setTimeout(waitMs, false, { signal: bound.signal, ref: false }).catch(() => false)
    // No request is sent while an earlier one, which lost to its bound, may still run.
    const clear = await Promise.race([Promise.all(pending.values()).then(() => true), expired])
    const refused = clear && send && idle !== undefined && !await Promise.race([Promise.resolve().then(idle).catch(() => false), expired])
    if (clear && send && !refused) pending.set(directory, Promise.resolve().then(() => client.instance.dispose({ query: { directory } }))
      .catch(() => {}).finally(() => pending.delete(directory)))
    const answered = clear && !refused && await Promise.race([(pending.get(directory) ?? Promise.resolve()).then(() => true), expired])
    bound.abort()
    if (answered) await timers.setTimeout(DISPOSE_QUIET_MS)
    return answered
  })
  return disposals
}

function withNodeFirst(searched = "") {
  const node = path.dirname(process.execPath)
  const folders = searched.split(path.delimiter).filter(Boolean)
  return folders[0] === node ? searched : [node, ...folders.filter((folder) => folder !== node)].join(path.delimiter)
}

// Provider options that bound a request to `ms`. A local server's first prefill can take many
// minutes, so where the runtime also bounds headers and chunks, they get the same bound and
// never cut a request short sooner. whole, when longer, bounds the whole request alone (a gateway
// reply may think for its wall clock first), and between the wait between chunks (a gateway's
// reply may be quiet for its contract's no-byte bound while it folds), while headers keep `ms`.
// Runtime 1.19's wait between chunks times each read of the provider fetch's response body, so any
// byte of it counts: an SSE comment or keepalive too, not only a parsed event.
export function providerTimeouts(ms, whole = ms, between = ms) {
  return CAPABILITIES.providerTimeouts === "phases" ? { timeout: whole, ...phaseTimeouts(ms, between) } : { timeout: whole }
}

// The options with which a runtime that has them bounds the wait for headers and between chunks.
export const phaseTimeouts = (ms, between = ms) => ({ headerTimeout: ms, chunkTimeout: between })

/**
 * Takes the whole request's bound off a provider's options, for a fetch that applies it from its own
 * call instead (src/nurel-leases.js connectFetch, which grows it for a reply its nurel gateway runs in
 * extend, from that reply's own headers); returns it, or undefined where none was set. The waits for
 * headers and between chunks stay the runtime's.
 * @param {Record<string, unknown>} options a provider's options, changed in place
 */
export function takeRequestTimeout(options) {
  const ms = options.timeout
  options.timeout = false
  return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined
}

/**
 * The error a provider fetch ends a reply's stream with once no chunk came within the wait between
 * chunks the runtime itself would have applied (ms): runtime 1.19 retries a reset connection as it
 * retries its own read timeout, sending the same request again.
 */
export function chunkWaitError(ms) {
  return Object.assign(new Error(`No chunk arrived within ${ms} ms`), { code: "ECONNRESET" })
}

// What runtime 1.19.4 reads as a passing failure in the words of an error that is no API error (its
// session retry, over the message its error conversion keeps): an HTTP status it retries, a rate limit,
// an overload, a lost connection or a timeout, anywhere in the text.
const RETRIED_WORDS = ["too_many_requests", "exhausted", "unavailable"]
const RETRIED_PATTERNS = [/429|500|502|503|504|524/i, /rate increased too quickly|rate limit|rate-limit|rate_limit|too many requests/i,
  /overloaded|service unavailable|service_unavailable|service-unavailable|internal error|internal_error|internal server error|server error|server_error|server-error|provider returned error|provider_returned_error|provider-returned-error/i,
  /terminated|fetch failed|failed to fetch|network[-_\s]error|upstream connect|connection error|connection refused|connection lost|socket connection was closed|socket hang up|reset before headers|getaddrinfo|enotfound|eai_again|econnrefused|econnreset|etimedout/i,
  /^timeout$|\b(?:request|response|connection|network|stream|read) (?:timeout|timed out|time out)\b/i, /try your request again|retry your request|resource exhausted|resource_exhausted/i,
  /\btry again (?:later|in\b)|\b(?:currently|temporarily) at capacity\b/i]

/**
 * Whether the runtime sends a request again by itself once its stream failed with an error of these
 * words. A failure NurelCode makes final (one a model outage continues, a watchdog's report) must never
 * read so, or the runtime sends the same request again behind NurelCode's back; test/final-words.test.js
 * holds this to the pinned runtime's own predicate.
 * @param {string} text
 */
export function retriedWords(text) {
  const lower = text.toLowerCase()
  return RETRIED_WORDS.some((word) => lower.includes(word)) || RETRIED_PATTERNS.some((pattern) => pattern.test(text))
}

/**
 * Takes the runtime's own bounds off a provider whose fetch waits before it sends (in a lane's
 * queue): the runtime starts them when it calls that fetch, so the wait would spend them. Returns
 * what applies them from the send instead, send => fetch. An unset header bound (the runtime's
 * 5-minute default) gives way to the request's; the bound between chunks starts with the
 * response, so it stays with the runtime. The request's bound holds to the end of its response's
 * body: the response stays the object the send gave (a wrapper below keys what it knows of it on
 * it), and its reader releases the bound once it has read, cancelled or failed on that body
 * (src/timeout-signal.js releaseRead); one nobody releases keeps it until it fires.
 * @param {Record<string, unknown>} options a provider's options, changed in place
 */
export function sendTimeouts(options) {
  const phases = CAPABILITIES.providerTimeouts === "phases"
  const [request, headers] = [options.timeout, phases ? options.headerTimeout : undefined].map((ms) => Number.isSafeInteger(ms) && ms > 0 ? ms : undefined)
  options.timeout = false
  if (phases) options.headerTimeout = false
  if (!request && !headers) return (send) => send
  return (send) => (url, init = {}) => {
    const waiting = new AbortController()
    const timer = headers && setTimeout(() => waiting.abort(new DOMException("No response headers within the provider's bound", "TimeoutError")), headers)
    const bound = request && timeBound(request)
    const signals = [init.signal === undefined && url instanceof Request ? url.signal : init.signal, waiting.signal, bound?.signal].filter(Boolean)
    return Promise.resolve().then(() => send(url, { ...init, signal: AbortSignal.any(signals) }))
      .then((response) => { if (bound) releaseWhenRead(response, bound.clear); return response }, (error) => { bound?.clear(); throw error })
      .finally(() => clearTimeout(timer))
  }
}

// Request headers the provider fetch wrapper removes: session identifiers NurelCode does not use.
export const strippedHeaders = () => CAPABILITIES.sessionHeaders.filter((name) => ![CAPABILITIES.sessionHeader, PARENT_HEADER].includes(name))

// Only transport errors that precede HTTP dispatch qualify. The installed runtimes
// call a refused connection or a failed name lookup ConnectionRefused (or FailedToOpenSocket);
// Node calls them ECONNREFUSED and ENOTFOUND.
// A reset, read timeout or premature close may follow accepted inference.
export function beforeConnection(error) {
  const codes = new Set(["ConnectionRefused", "FailedToOpenSocket", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT",
    "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT",
    "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"])
  const seen = new Set()
  for (let cause = error; cause && !seen.has(cause); cause = cause.cause) {
    seen.add(cause)
    if (cause.code !== undefined) return codes.has(cause.code)
  }
  return false
}

/**
 * A plugin's hooks under the runtime's keys. admit(turn, message) receives NurelCode's admission
 * views; the message owns text insertion, model changes and refusal. userMessage is retained for
 * features not yet migrated and keeps the runtime's payload. Other hooks keep its arguments: configure
 * (config), tools (the tool map), beforeTool and afterTool (call, output), userMessage (a new
 * user message), sampling (request parameters), headers (request headers), rewriteHistory and
 * rewriteSystem (the messages and system prompt a request sends), onEvent ({ event }).
 * onDispose tears the plugin down once its Instance, `directory`, is disposed; where the disposed
 * event is that teardown, onEvent never sees it. A userMessage that throws refuses the turn; where
 * the runtime hides why (hookErrors "hidden"), the message is shown anyway (showRefusal), with a
 * toast through `client` when given. `capabilities` stands in for this runtime's in tests.
 */
export function hooks(spec, capabilities = CAPABILITIES) {
  const unknown = Object.keys(spec).filter((name) => !Object.hasOwn(HOOK_KEYS, name) && !["admit", "onAdmissionError", "directory", "onDispose", "client"].includes(name))
  if (unknown.length) throw new Error(`Unknown plugin hooks: ${unknown.join(", ")}`)
  if (spec.admit && spec.userMessage) throw new Error("A feature declares admit or userMessage, never both")
  if (spec.onAdmissionError && !spec.admit) throw new Error("onAdmissionError requires an admit hook")
  const visible = (hook) => (...args) => Promise.resolve().then(() => hook(...args)).catch((error) => {
    showRefusal(error, spec.client)
    throw error
  })
  // Headless prompts may omit input.agent even though the runtime has already
  // resolved the user message's agent. Admission must see that same identity.
  const userMessage = (input, output) => spec.admit ? admitMessage(spec, input, output)
    : spec.userMessage(input.agent === undefined && output.message?.agent !== undefined
      ? { ...input, agent: output.message.agent } : input, output)
  const built = Object.fromEntries(Object.entries(HOOK_KEYS).filter(([name]) => spec[name] !== undefined || name === "userMessage" && spec.admit !== undefined)
    .map(([name, key]) => [key, name !== "userMessage" ? spec[name] : capabilities.hookErrors === "hidden" ? visible(userMessage) : userMessage]))
  if (!spec.onDispose) return reportedHooks(built)
  if (!spec.directory) throw new Error("onDispose needs the plugin's Instance directory")
  // The teardown runs once, however many of its boundaries arrive; a later call joins the first.
  const teardown = { running: undefined }
  const dispose = () => teardown.running ??= (async () => spec.onDispose())()
  // `dispose` is registered on every runtime: one without the hook ignores it, and whoever holds
  // the plugin (a plugin that runs it inside its own, a test) tears it down with it. Where the
  // runtime calls it, it is the one teardown; otherwise the disposed event for this directory is.
  if (capabilities.disposeHook || !capabilities.disposedEvent) return reportedHooks({ ...built, dispose })
  return reportedHooks({
    ...built,
    dispose,
    event: async (input) => input.event?.type === EVENTS.disposed && input.event.properties?.directory === spec.directory ? dispose() : spec.onEvent?.(input),
  })
}

// The runtime's server swallows what its plugins throw (it installs empty unhandledRejection and
// uncaughtException handlers), so each hook that fails is also noted in the runtime log, naming the
// plugin whose start built it (src/startup.js pluginName, src/runtime-log.js logPluginFailure). The
// runtime sees the same: the same error thrown, or the same rejection, and a hook's value as it was.
// A refusal is a hook's answer, not a failure, and is shown where it happens: chat.message refuses a
// turn, and the tool hooks refuse a call or make its result an error.
const ANSWERS = [HOOK_KEYS.userMessage, HOOK_KEYS.beforeTool, HOOK_KEYS.afterTool]

function reportedHooks(built) {
  const plugin = pluginName.getStore() ?? "a NurelCode plugin"
  const report = (key) => (error) => {
    void import("../../runtime-log.js").then((log) => log.logPluginFailure(plugin, key, error), () => undefined)
    throw error
  }
  return Object.fromEntries(Object.entries(built).map(([key, hook]) => [key, typeof hook !== "function" || ANSWERS.includes(key) ? hook : function (...args) {
    // A hook may answer at once, or throw at once: either must reach the runtime as it would have.
    try {
      const result = Reflect.apply(hook, this, args)
      return typeof result?.then === "function" ? result.then(undefined, report(key)) : result
    } catch (error) { return report(key)(error) }
  }]))
}

// A rejection nothing handled, raised in NurelCode's own code, is noted the same way, under the
// module its first frame of NurelCode's is in. Only in the runtime (Bun), which already handles
// every rejection: in Node a listener would end the default exit on one.
const SOURCE = fileURLToPath(new URL("../../", import.meta.url))
if (process.versions.bun) process.on("unhandledRejection", (reason) => {
  const frame = String(reason?.stack ?? "").split("\n").slice(1).find((line) => line.includes(SOURCE) || line.includes(pathToFileURL(SOURCE).href))
  const module = frame?.match(/([\w.-]+)\.[cm]?jsx?:\d+/)?.[1]
  if (module) void import("../../runtime-log.js").then((log) => log.logPluginFailure(module, "unhandled rejection", reason), () => undefined)
})

async function admitMessage(spec, input, output) {
  // Observational features can preserve their best-effort outer boundary when
  // a view cannot be constructed. No feature or edit runs without that view.
  const view = await Promise.resolve().then(() => admissionViews(input, output)).catch(async (error) => {
    if (!spec.onAdmissionError) throw error
    await spec.onAdmissionError(error)
  })
  if (!view) return
  try { return await spec.admit(view.turn, view.message) }
  finally { view.close() }
}

function admissionViews(input, output) {
  if (!Array.isArray(output?.parts)) throw new Error("Admission needs a message parts array")
  if (input.messageID !== undefined && output.message?.id !== undefined && input.messageID !== output.message.id
    || output.message?.sessionID !== undefined && input.sessionID !== output.message.sessionID) throw new Error("Admission message identity differs from its turn")
  const model = output.message?.model ?? input.model
  const turn = Object.freeze({ sessionID: input.sessionID, messageID: input.messageID ?? output.message?.id,
    agent: output.message?.agent ?? input.agent,
    model: typeof model?.providerID === "string" && typeof model.modelID === "string"
      ? Object.freeze({ providerID: model.providerID, modelID: model.modelID, ref: `${model.providerID}/${model.modelID}`,
        ...model.variant !== undefined ? { variant: model.variant } : {} }) : undefined })
  const lifetime = { open: true }
  const editable = () => {
    if (!lifetime.open || output.message?.role !== "user" || ![turn.sessionID, turn.messageID].every((id) => typeof id === "string" && id))
      throw new Error("Admission editing needs an active bound session and user message")
  }
  const appendText = (text, properties = {}) => {
    editable()
    if (typeof text !== "string") throw new Error("Admission text must be a string")
    const addition = { ...properties, id: properties.id ?? partID(), sessionID: turn.sessionID, messageID: turn.messageID, type: "text", text, synthetic: true }
    const existing = output.parts.find((part) => part.id === addition.id)
    if (existing) {
      if (!isDeepStrictEqual(existing, addition)) throw new Error("Admission part identity already holds different content")
      return
    }
    output.parts.push(addition)
  }
  return { turn, close: () => { lifetime.open = false }, message: Object.freeze({
    get role() { return output.message?.role },
    get text() { return output.parts.filter((part) => part.type === "text" && !part.ignored).map((part) => part.text).join("\n") },
    get parts() {
      return Object.freeze(output.parts.map((part) => Object.freeze({ id: part.id,
        type: ["text", "reasoning", "tool", "file"].includes(part.type) ? part.type : "other",
        synthetic: part.synthetic === true, ignored: part.ignored === true,
        ...part.type === "text" && part.metadata?.[PEER_ORIGIN] === true ? { origin: "peer" } : {},
        ...typeof part.text === "string" ? { text: part.text } : {},
        ...part.type === "file" ? { file: Object.freeze({ mime: part.mime, url: part.url, filename: part.filename }) } : {} })))
    },
    addText(text) {
      appendText(text)
    },
    restoreText(part) {
      if (part?.type !== "text" || part.synthetic !== true || typeof part.id !== "string" || !part.id || typeof part.text !== "string"
        || part.sessionID !== undefined && part.sessionID !== turn.sessionID || part.messageID !== undefined && part.messageID !== turn.messageID)
        throw new Error("A restored admission note must be synthetic text from this session and message")
      appendText(part.text, structuredClone(part))
    },
    setModel(ref) {
      editable()
      if (typeof ref !== "string" || !/^[^\s/]+\/\S+$/.test(ref)) throw new Error("Admission model needs a provider/model reference on a user message")
      output.message.model = { providerID: ref.slice(0, ref.indexOf("/")), modelID: ref.slice(ref.indexOf("/") + 1) }
    },
    refuse(reason) {
      if (!lifetime.open) throw new Error("Admission already ended")
      if (reason === undefined || reason instanceof Error) throw reason
      if (typeof reason === "string") throw new Error(reason)
      throw new Error("A refusal reason must be text or an error")
    },
  }) }
}

/**
 * Shows why a turn was refused where the runtime only reports an opaque server error: a `run`
 * process prints it to its caller's stderr, as the runtime did before; the TUI gets a toast through
 * `client`, after the runtime's own error notice; and the launcher's failures file
 * (FAILURES_VARIABLE) keeps it for the launcher to print once the runtime exits.
 * @param {unknown} error
 * @param {{ tui?: { showToast?: Function } } | undefined} client
 */
function showRefusal(error, client) {
  // A handled hidden request deliberately rejects with undefined, keeping both
  // the prompt and notices empty (inline commands and Files requests).
  if (error === undefined) return
  // A plugin running another's hooks inside its own would show the same refusal twice.
  if (error instanceof Error && shown.has(error)) return
  if (error instanceof Error) shown.add(error)
  const message = error instanceof Error ? error.message : String(error)
  // Delivery is best effort: an unavailable journal or closed output cannot replace the
  // original refusal, and one failed channel must not prevent the remaining channels.
  if (process.env[FAILURES_VARIABLE]) {
    try { appendFileSync(process.env[FAILURES_VARIABLE], `${JSON.stringify({ at: Date.now(), message })}\n`) } catch {}
  }
  showNotice(message, client, "error")
}

/**
 * Shows a plugin's one-line notice where the user is: a `run` process prints it to its caller's
 * stderr; the TUI gets a toast through `client`, after the runtime's own notices. Best effort.
 * @param {string} message
 * @param {{ tui?: { showToast?: Function } } | undefined} client
 * @param {"info" | "warning" | "error"} [variant]
 */
export function showNotice(message, client, variant = "info") {
  if (process.argv[2] === cli.run({})[0]) {
    try { writeSync(2, `${message}\n`) } catch {}
  }
  if (client?.tui?.showToast) timers.setTimeout(500, undefined, { ref: false })
    .then(() => client.tui.showToast({ body: { title: "NurelCode", message: message.slice(0, 400), variant, duration: variant === "error" ? 15000 : 10000 } })).catch(() => undefined)
}

/**
 * Shows a toast in the terminal UI only, unlike showNotice. Best effort: it never rejects.
 * @param {{ tui?: { showToast?: Function } } | undefined} client
 * @param {{ title: string, message: string, variant?: string, duration?: number }} body
 */
export function showToast(client, body) {
  return Promise.resolve().then(() => client?.tui?.showToast({ body })).catch(() => undefined)
}

/**
 * Deletes the session `id` through the runtime's own client (a plugin's input.client): its child
 * sessions, messages, parts and event history go with it. Resolves undefined once it is gone, or was not
 * there (the SDK's { error } with EXPECTATIONS.sdkErrors.missingSession, which runtime verify C30
 * checks), else why not, in a line. Never rejects.
 * @param {{ session: { delete: Function } }} client
 * @param {string} id
 * @param {{ directory?: string }} [options]
 */
export async function deleteSession(client, id, { directory } = {}) {
  const result = await Promise.resolve().then(() => client.session.delete({ path: { id }, ...directory ? { query: { directory } } : {} })).catch((error) => ({ error: { name: String(error.message) } }))
  if (!result?.error || result.response?.status === EXPECTATIONS.sdkErrors.missingSession) return undefined
  return String(result.error?.data?.message ?? result.error?.name ?? JSON.stringify(result.error)).slice(0, 200)
}

// Stops the turn running in a session, as the user's interrupt does. Best effort: it never
// rejects, and resolves before the turn has necessarily stopped.
export function abortTurn(client, sessionID, directory) {
  return Promise.resolve().then(() => client.session.abort({ path: { id: sessionID }, query: { directory } })).catch(() => undefined)
}

const shown = new WeakSet()

// The refusals plugins noted in `file` (FAILURES_VARIABLE) while a runtime ran, each once.
export async function refusals(file) {
  const text = await readFile(file, "utf8").catch(() => "")
  return [...new Set(text.split("\n").flatMap((line) => {
    try {
      const entry = JSON.parse(line)
      return typeof entry?.message === "string" && entry.message ? [entry.message] : []
    } catch { return [] }
  }))]
}

// NurelCode's names for a plugin's runtime hooks, as hooks() takes them (without its teardown),
// so one plugin can run another's hooks inside its own.
export function hookSpec(built) {
  return Object.fromEntries(Object.entries(HOOK_KEYS).filter(([, key]) => built[key] !== undefined).map(([name, key]) => [name, built[key]]))
}

// Rewrites a stored message part, such as a running tool's title. This version's plugin client
// has no method for it, so the client's request client sends the runtime's own route; undefined
// where the client cannot send it. signal, when given, stops the request.
export function writePart(client, part, directory, signal) {
  return client._client?.patch?.({ url: PART_ROUTE, path: { sessionID: part.sessionID, messageID: part.messageID, partID: part.id }, query: { directory }, body: part, ...signal ? { signal } : {} })
}

// Asks an agent one question in a session of its own that may only read (read, glob, grep, list), and
// resolves { sessionID, text }: its answer's text. Used for advisory reviews nothing waits on.
export async function askAgent(client, { directory, agent, title, text, signal }) {
  const created = await client.session.create({ query: { directory }, signal, body: { title, permission: [{ permission: "*", pattern: "*", action: "deny" },
    ...["read", "glob", "grep", "list"].map((permission) => ({ permission, pattern: "*", action: "allow" }))] } })
  if (created?.error || typeof created?.data?.id !== "string") throw new Error(`The runtime did not create the session: ${runtimeText(JSON.stringify(created?.error ?? "no id")).slice(0, 300)}`)
  const result = await client.session.prompt({ path: { id: created.data.id }, query: { directory }, signal, body: { agent, parts: [{ type: "text", text }] } })
  if (result?.error) throw new Error(`The agent did not answer: ${runtimeText(JSON.stringify(result.error)).slice(0, 300)}`)
  return { sessionID: created.data.id, text: (result?.data?.parts ?? []).filter((part) => part.type === "text" && !part.synthetic).map((part) => part.text).join("\n").trim() }
}

// Answers a permission ask a server plugin saw in a permission.asked event ({ id, sessionID }): reply
// is "once", "always" or "reject"; a rejection's message reaches the agent with the tool's result (the
// runtime's "rejected permission ... with the following feedback"), so it learns why. This version's
// plugin client answers only through the session route, which takes no message, so the client's
// request client sends the reply route. Resolves the runtime's answer, { error } when it refused.
export function replyPermission(client, request, reply, { directory, message } = {}) {
  if (typeof client._client?.post !== "function")
    return client.postSessionIdPermissionsPermissionId({ path: { id: request.sessionID, permissionID: request.id }, query: { directory }, body: { response: reply } })
  return client._client.post({ url: PERMISSION_REPLY_ROUTE, path: { requestID: request.id }, query: { directory }, body: { reply, ...message ? { message } : {} },
    headers: { "Content-Type": "application/json" } })
}

// The 1.19 legacy plugin bridge exposes a lazy Effect as context.metadata, so
// awaiting it never writes progress. Keep the runtime's schema/SDK here and give
// NurelCode tools an awaited, bounded update of their own running part instead.
export function toolExecution(input, execute, { timeoutMs = 3000 } = {}) {
  if (!input.client?.session?.message || !input.client._client?.patch) return execute
  return async (args, context) => {
    const lifetime = new AbortController()
    const state = { open: true, writes: Promise.resolve(false) }
    const progress = (value) => {
      if (!state.open || !value || typeof value !== "object" || value.title !== undefined && typeof value.title !== "string"
        || value.metadata !== undefined && (value.metadata === null || typeof value.metadata !== "object" || Array.isArray(value.metadata))) return Promise.resolve(false)
      const fields = structuredClone({ ...value.title !== undefined ? { title: value.title } : {}, ...value.metadata !== undefined ? { metadata: value.metadata } : {} })
      if (!Object.keys(fields).length) return Promise.resolve(false)
      state.writes = state.writes.then(() => {
        if (![context.sessionID, context.messageID, context.callID].every((id) => typeof id === "string" && id)
          || context.directory !== undefined && context.directory !== input.directory) return false
        return withTimeout(timeoutMs, async (signal) => {
          const call = (operation) => duringWatch(Promise.resolve().then(() => { signal.throwIfAborted(); return operation() }), signal)
          const response = await call(() => input.client.session.message({ path: { id: context.sessionID, messageID: context.messageID }, query: { directory: input.directory }, signal }))
          const message = response?.data
          if (response?.error || message?.info?.id !== context.messageID || message.info.sessionID !== context.sessionID
            || !transcript.isRunning(message.info) || message.info.path?.cwd !== input.directory || !Array.isArray(message.parts)) return false
          const parts = message.parts.filter((part) => part.type === "tool" && part.callID === context.callID)
          const part = parts[0]
          if (parts.length !== 1 || typeof part.id !== "string" || !part.id || part.sessionID !== context.sessionID
            || part.messageID !== context.messageID || part.state?.status !== "running") return false
          const written = await call(() => input.client._client.patch({ url: PART_ROUTE,
            path: { sessionID: context.sessionID, messageID: context.messageID, partID: part.id }, query: { directory: input.directory },
            body: { ...part, state: { ...part.state, ...fields } }, signal }))
          return Boolean(written && !written.error)
        }, lifetime.signal, context.abort)
      }).catch(() => false)
      return state.writes
    }
    try { return await execute(args, { ...context, metadata: progress, progress }) }
    finally {
      state.open = false
      // A tool that did not await its void-style metadata calls still flushes
      // them before completion, with one bound for the entire remaining queue.
      const timer = setTimeout(() => lifetime.abort(), timeoutMs)
      await state.writes.finally(() => { clearTimeout(timer); lifetime.abort() })
    }
  }
}

// Argument lists for the runtime's commands. config prints the configuration the runtime resolved, as JSON.
export const cli = {
  version: () => ["--version"],
  help: () => ["--help"],
  config: () => ["debug", "config"],
  run: (options) => ["run", ...(options.format ? ["--format", options.format] : []), ...(options.agent ? ["--agent", options.agent] : []),
    ...(options.session ? ["--session", options.session] : []), ...(options.message === undefined ? [] : [options.message])],
  tui: (options) => [...(options.session !== undefined ? ["--session", options.session] : []), ...(options.resume ? ["--continue"] : []), ...(options.passthrough ?? [])],
  // The default TUI owns its server worker, even when --port/--hostname makes it use HTTP.
  // Explicit attach does not; other argv stays unknown rather than duplicating the runtime parser.
  tuiOwnership: (args = []) => args[0] === "attach" ? "attached" : args.length === 0 ? "owned" : "unknown",
  // The session a TUI argument list opens (--session ID, -s ID, --session=ID), and whether it continues
  // the latest one (--continue, -c).
  tuiSession: (args = []) => {
    const index = args.findIndex((arg) => arg === "--session" || arg === "-s" || arg.startsWith("--session="))
    return { session: index < 0 ? undefined : args[index].startsWith("--session=") ? args[index].slice(10) : args[index + 1], resume: args.some((arg) => arg === "--continue" || arg === "-c") }
  },
  // A headless server for SDK clients (serverPassword, sdkClient).
  serve: (options) => ["serve", "--hostname", options.hostname, "--port", String(options.port)],
  // The URL a server (cli.serve) announces in its standard output once it handles requests. Its port
  // accepts connections earlier: 1.19.4 listens before it attaches its request handler, and a request
  // accepted in between is never answered.
  listening: (output) => /server listening on (http:\/\/\S+)\r?\n/.exec(output)?.[1],
  // A terminal UI for a server that runs already (cli.serve), on `directory` and `session` when given.
  // It reads the server's password from the environment serverPassword makes, never the command line.
  attach: (options) => ["attach", options.url, "--dir", options.directory, ...(options.session ? ["--session", options.session] : [])],
  // The run options a continuation of a run keeps: how it prints, the reasoning it shows, the model
  // variant, the folder it runs in and its permission choice.
  runKept: { values: ["--format", "--variant", "--dir"], switches: /^--(?:no-)?thinking(?:=.*)?$|^--auto$|^--yolo$|^--dangerously-skip-permissions$/ },
  // Whether a run's arguments ask for JSON events.
  runJSON: (args) => args.some((arg, index) => arg === "--format=json" || arg === "--format" && args[index + 1] === "json"),
  // A standalone recorded task can change its output format and thinking display only.
  // Never pass through a supplied session, command, file, server or model override.
  replayPrompt(args) {
    if (!Array.isArray(args) || args[0] !== "run" || args.length < 2 || !args.every((arg) => typeof arg === "string")) return
    const flags = args.slice(1, -1).filter((arg) => !["--thinking", "--no-thinking", "--format=json"].includes(arg))
    if (flags.length && !(flags.length === 2 && flags[0] === "--format" && flags[1] === "json")) return
    const message = args.at(-1)
    if (message.trim() && !message.trimStart().startsWith("-") && !message.includes("\0")) return message
  },
  // The positional prompt argument supplied to a headless `run` invocation, or undefined when input
  // arrives only on stdin. Skips every `run` flag that consumes the next argv token as its value.
  runPrompt(args) {
    if (!Array.isArray(args) || args[0] !== "run") return undefined
    const values = new Set(["--log-level", "--command", "-s", "--session", "-m", "--model", "--agent", "--format", "-f", "--file", "--title", "--attach", "-p", "--password", "-u", "--username", "--dir", "--port", "--variant"])
    const positional = []
    let rest = false
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]
      if (rest) { positional.push(arg); continue }
      if (arg === "--") { rest = true; continue }
      if (values.has(arg)) { i++; continue }
      if (arg.startsWith("-")) continue
      positional.push(arg)
    }
    return positional.length ? positional.join(" ") : undefined
  },
}

// How a `run --format json` process ended. A session error arrives as an `error` event, and
// is the session's failure, not a crash of the process, even where the runtime then exits 1. A run
// that printed no event at all ran no turn (1.4 exits 0 so after a plugin refused the turn).
export function runOutcome(result) {
  const error = result.events.findLast((event) => event.type === "error")?.error
  const sessionFailed = error !== undefined && (result.code === 0 || CAPABILITIES.runErrorExit && result.code === 1)
  const ran = result.events.length > 0
  return { ok: result.code === 0 && error === undefined && ran, crashed: result.code !== 0 && !sessionFailed,
    error: error ? error.data?.message ?? error.name ?? "Session error" : result.code === 0 && !ran ? "No turn ran" : undefined }
}

// The session in the runtime's exit epilogue, from its text without terminal styling.
export const banner = {
  // The command the epilogue offers for resuming the session, which banner.parse reads.
  resume: EPILOGUE.resume,
  parse(plain) {
    if (!plain.includes(EPILOGUE.resume) || !plain.includes(EPILOGUE.logo)) return undefined
    const match = plain.match(/^(?:[^\n]*\n){4}\n  Session {3}([^\r\n]*)\n  Continue {2}opencode -s (ses_[A-Za-z0-9]+)\n{1,2}$/)
    return match ? { title: match[1], sessionID: match[2] } : undefined
  },
}

// The node_modules folder holding the plugin API at `version` (its generation's package), this
// runtime's unless a candidate runtime's is asked for, so an isolated runtime config folder can use
// it instead of installing the plugin API from npm. The runtime installs it into each config folder
// it reads: NurelCode's own runtime's, and a stock runtime's shared one.
export async function pluginModules(given, version = CAPABILITIES.version ?? RUNTIME.version) {
  const folders = runtimeFolders({ HOME: homedir(), ...process.env })
  const candidates = given ?? [path.join(homedir(), ".opencode", "node_modules"), fileURLToPath(new URL("../../../../../.nurel/runtime/node_modules", import.meta.url)),
    ...[folders.config.own, folders.config.shared, folders.cache.shared].map((folder) => path.join(folder, "node_modules"))]
  const versions = await Promise.all(candidates.map((candidate) => readFile(path.join(candidate, runtimePackages(version).pluginPackage, "package.json"), "utf8").then(JSON.parse).then((manifest) => manifest.version).catch(() => undefined)))
  return candidates[versions.indexOf(version)]
}

// The variables that make a runtime server (cli.serve) answer only callers holding `password`, by
// basic authentication; sdkClient sends it.
export const serverPassword = (password) => ({ OPENCODE_SERVER_USERNAME: SERVER_USER, OPENCODE_SERVER_PASSWORD: password })
const SERVER_USER = "nurelcode"
// The authorization a caller sends to the server serverPassword guards with `password`.
export const serverAuthorization = (password) => `Basic ${Buffer.from(`${SERVER_USER}:${password}`).toString("base64")}`

// The pinned control plane can move an existing session without moving Git changes.
// A successful response has no body. Re-read the identity before dispatching any work.
export async function relocateSession(server, { sessionID, from, directory, parentID }, signal) {
  const headers = { authorization: serverAuthorization(server.password), "content-type": "application/json" }
  const read = async () => {
    const response = await fetch(server.url + "/session/" + encodeURIComponent(sessionID) + "?" + new URLSearchParams({ directory }), { headers, signal })
    const data = response.ok && await response.json()
    if (data?.id !== sessionID || (data.parentID ?? undefined) !== parentID || data.time?.archived)
      throw new Error("The runtime session identity changed")
    return data.directory
  }
  const current = await read()
  if (current === directory) return
  if (current !== from) throw new Error("The runtime session belongs to another directory")
  const reply = await fetch(server.url + "/experimental/control-plane/move-session", {
    method: "POST", headers, signal, body: JSON.stringify({ sessionID, destination: { directory }, moveChanges: false }),
  })
  if (!reply.ok || await read() !== directory) throw new Error("The runtime could not confirm the new session directory")
}

// The session states (directoryStates) of `directory` on the server at `url` that serverPassword
// guards with `password`: one loopback request, with the same validation the TUI's reads have.
export function servedStates({ url, password, directory, signal }) {
  const authorization = serverAuthorization(password)
  const client = { session: { status: async (request) => {
    const response = await fetch(`${url}/session/status?${new URLSearchParams({ directory: request.query.directory })}`, { headers: { authorization }, signal: request.signal })
    return response.ok ? { response, data: await response.json() } : { response, error: { status: response.status } }
  } } }
  return directoryStates(client, { directory, signal })
}

// A client of the runtime's own SDK in `modules` (the node_modules folder holding its plugin API and
// SDK at `version`) for the server at `url`: the client the TUI's api.client is, through which the
// Files panel and Changes view reach the runtime.
// Server plugins receive the legacy SDK, whose generated surface omits these
// list routes. Its bound transport preserves in-process fetch, auth and routing.
// Host clients use the v2 SDK's public methods and flat parameters instead.
export async function pendingAsks(client, { directory, signal }) {
  const replies = await Promise.all(["permission", "question"].map((kind) => typeof client[kind]?.list === "function"
    ? client[kind].list({ directory }, { signal })
    : typeof client._client?.get === "function" ? client._client.get({ url: `/${kind}`, query: { directory }, signal }) : undefined))
  if (!replies.every((reply) => reply && !reply.error && Array.isArray(reply.data)
    && reply.data.every((ask) => typeof ask?.sessionID === "string" && ask.sessionID))) return
  return { permissions: replies[0].data, questions: replies[1].data }
}

export async function coordinatorSession(client, { directory, sessionID, signal }) {
  const reply = await client.session.get({ path: { id: sessionID }, query: { directory }, signal })
  return !reply?.error && reply?.data?.id === sessionID && !reply.data.parentID ? reply.data : undefined
}

export async function observeCoordinator(client, { directory, sessionID, signal }) {
  const [status, session, asks, page, children] = await Promise.all([
    client.session.status({ query: { directory }, signal }),
    coordinatorSession(client, { directory, sessionID, signal }),
    pendingAsks(client, { directory, signal }),
    transcript.messagePage(client, { sessionID, directory, limit: 100, signal }),
    client.session.children({ path: { id: sessionID }, query: { directory }, signal }),
  ])
  if (!status || status.error || !session || !asks || !page || children?.error || !Array.isArray(children?.data)
    || !children.data.every((child) => typeof child?.id === "string" && child.id && child.parentID === sessionID)) return
  return { status: status.data, session, asks, messages: page.messages, before: page.before,
    children: children.data.map((child) => ({ id: child.id, updatedAt: child.time?.updated, busy: !idleSessionStatus(status.data, child.id) })) }
}

export function promptCoordinator(client, { directory, sessionID, agent, id, text, signal }) {
  return client.session.promptAsync({ path: { id: sessionID }, query: { directory }, signal,
    body: { agent, messageID: id, parts: [transcript.textPart(text)] } })
}

// The independent audit has its own child transcript and only file inspection
// permissions, even if the user has opted into wider permissions for Main.
export async function startGoalAudit(client, { directory, sessionID, signal, agent, id, text }) {
  const created = await client.session.create({ query: { directory }, signal, body: { title: "Independent goal verification", parentID: sessionID,
    permission: [{ permission: "*", pattern: "*", action: "deny" },
      ...["read", "glob", "grep", "list"].map((permission) => ({ permission, pattern: "*", action: "allow" }))] } })
  if (created?.error || !created?.data?.id || created.data.parentID !== sessionID || created.data.directory !== directory)
    throw new Error("The runtime could not confirm the independent review session")
  const child = created.data.id
  const response = await promptCoordinator(client, { sessionID: child, directory, agent, id, text, signal })
  return response && !response.error ? { child } : response
}

// Completed replies remain counted across restarts and compaction. Older runs
// keep their authorized cache-inclusive limits. Do not accept a verdict
// from a different child, parent input, agent, summary or interrupted attempt.
export async function inspectGoalRun(client, { directory, observed, run, state, pending, signal }) {
  const counted = { ...state.counted }
  const checkedThrough = { ...state.checkedThrough }
  let cacheRead = state.cacheRead ?? 0
  const audit = pending?.review && pending.child
  const inspections = []
  let answeredAt
  const sessions = [run.sessionID, ...observed.children.filter((item) => item.id === audit || item.updatedAt >= run.started || item.busy || !item.updatedAt).map((item) => item.id)]
  const result = {}
  for (const sessionID of sessions) {
    let newest
    let unfinished = false
    let page = sessionID === run.sessionID ? observed : await transcript.messagePage(client, { sessionID, directory, limit: 100, signal })
    for (let depth = 0; ; depth++) {
      if (!page || depth > 50) throw new Error("The runtime could not confirm token usage")
      for (const message of page.messages) {
        const info = message.info
        if (info?.sessionID !== sessionID || info.role !== "assistant" || info.time?.created < run.started) continue
        if (!transcript.isComplete(info)) {
          unfinished = true
          continue
        }
        const usage = replyBudget(info, run)
        if (usage.tokens || usage.cacheRead || run.tokens === 0) {
          const key = sessionID + "/" + info.id
          if (counted[key] === undefined) cacheRead += usage.cacheRead
          counted[key] = Math.max(usage.tokens, counted[key] ?? 0)
          if (!newest || info.time.created >= newest.time.created) newest = info
        }
        if (sessionID !== audit || info.parentID !== pending.messageID || info.agent !== pending.review.agent || info.time.created < pending.at) continue
        // Keep only read receipts from this exact audit. Pages can arrive newest
        // first, so establish the verdict time before selecting preceding reads.
        if (run.research && transcript.isToolStep(info) && !info.error && !info.summary) {
          for (const part of message.parts) {
            const state = part.state
            if (part.type !== "tool" || part.tool !== "read" || state?.status !== "completed" || state.metadata?.interrupted
              || !state.output || typeof state.input?.filePath !== "string" || !state.input.filePath
              || !Number.isSafeInteger(state.time?.end) || !(state.time.start >= pending.at && state.time.end >= state.time.start)) continue
            const display = state.metadata?.display
            const file = path.relative(directory, path.resolve(directory, display?.path ?? state.input.filePath))
            const receipt = { path: file.split(path.sep).join("/") || ".", at: state.time.end }
            // A complete native listing can establish absence. Never infer
            // missing names by parsing rendered text or a paginated preview.
            if (display?.type === "directory") {
              if (transcript.resultCut(state) || display.truncated || display.offset !== 1 || !Array.isArray(display.entries)
                || display.totalEntries !== display.entries.length || !display.entries.every((entry) => typeof entry === "string")) continue
              receipt.entries = new Set(display.entries.map((entry) => entry.replace(/\/$/, "")))
            }
            inspections.push(receipt)
          }
        }
        if (transcript.isFinished(info)) {
          answeredAt = info.time.created
          result.answer = message.parts.filter((part) => part.type === "text" && !part.synthetic && !part.ignored).map((part) => part.text).join("\n").trim()
        }
      }
      if (!page.before || page.messages.some((message) => message.info?.time?.created < run.started)) break
      // Stop only on a previously checked reply. A missing checkpoint after
      // compaction falls back to a full scan. Always look for the audit answer.
      if (sessionID !== audit && page.messages.some(({ info }) => info?.sessionID === sessionID
        && (run.tokens === 0 || info.id === state.checkedThrough?.[sessionID]) && state.counted?.[sessionID + "/" + info.id] !== undefined)) break
      page = await transcript.messagePage(client, { sessionID, directory, limit: 100, before: page.before, signal })
    }
    // A newer reply may finish before an older one. Never advance a capped
    // run's checkpoint past a reply whose usage has yet to arrive.
    if (run.tokenBasis === "uncached" && run.tokens > 0 && !unfinished && newest) checkedThrough[sessionID] = newest.id
  }
  const tokens = Object.values(counted).reduce((sum, value) => sum + value, 0)
  if (![tokens, cacheRead].every((value) => Number.isSafeInteger(value) && value >= 0)) throw new Error("Invalid run token usage")
  if (run.research && answeredAt) result.inspections = inspections.filter((read) => read.at <= answeredAt)
  return { ...result, counted, tokens, cacheRead, checkedThrough }
}

function replyBudget(info, run) {
  if (!info.id || !Number.isSafeInteger(info.time.created)) throw new Error("Invalid runtime reply")
  const tokens = info.tokens
  const parts = [tokens?.input, tokens?.output, tokens?.reasoning, tokens?.cache?.write]
  const values = [...parts, tokens?.cache?.read, tokens?.total].filter((value) => value != null)
  if (run.tokens > 0 && !info.error && run.tokenBasis === "uncached" && !values.length) throw new Error("Missing runtime token usage")
  if (!values.every((value) => Number.isSafeInteger(value) && value >= 0)) throw new Error("Invalid runtime token usage")
  const read = tokens?.cache?.read ?? 0
  const total = tokens?.total ?? 0
  const fresh = parts.reduce((sum, value) => sum + (value ?? 0), 0)
  if (run.tokenBasis !== "uncached") return { tokens: total || fresh + read, cacheRead: 0 }
  if (total && read > total && fresh !== total) throw new Error("Inconsistent runtime token usage")
  // Input already excludes cache reads. A total normally includes them, but
  // never discount the explicit input, output, reasoning or cache writes twice.
  return { tokens: Math.max(fresh, total - read), cacheRead: read }
}

export function mayWriteCheckout(tool) {
  return ["edit", "write", "patch", "multiedit", "apply_patch", "bash"].includes(tool)
}

// The pinned backend removes idle entries from a successful status table. The
// caller must independently verify the session and resolve its pending asks.
export function idleSessionStatus(statuses, sessionID) {
  return Boolean(statuses) && typeof statuses === "object" && !Array.isArray(statuses)
    && [null, Object.prototype].includes(Object.getPrototypeOf(statuses))
    && (!Object.hasOwn(statuses, sessionID) || statuses[sessionID]?.type === "idle")
}

export async function sdkClient(modules, version, { url, password }) {
  const folder = path.join(modules, runtimePackages(version).sdkPackage)
  const manifest = JSON.parse(await readFile(path.join(folder, "package.json"), "utf8"))
  const { createOpencodeClient } = await import(pathToFileURL(path.join(folder, manifest.exports["./v2/client"].import)).href)
  return createOpencodeClient({ baseUrl: url, headers: { authorization: serverAuthorization(password) } })
}

// C25's raw view of a folder through that client: where the runtime places it (the worktree is its
// repository's top; outside git, a filesystem root), its VCS status by the runtime's own names, and
// how many files the file status route lists (1.19.4's always lists none, and NurelCode does not read
// it) or why that route failed.
export async function filesObservation(client, directory, options = {}) {
  const data = (reply) => {
    if (reply.error || reply.data === undefined) throw new Error(runtimeText(reply.error?.data?.message ?? reply.error?.message ?? "the runtime did not answer"))
    return reply.data
  }
  const observed = (operation, reply) => {
    const settled = reply.then(data)
    if (!options.observe) return settled
    options.observe(operation, "waiting")
    return settled.then((value) => { options.observe(operation, "answered"); return value },
      (error) => { options.observe(operation, "failed"); throw error })
  }
  const [paths, status] = await Promise.all([observed("path.get", client.path.get({ directory })), observed("vcs.status", client.vcs.status({ directory }))])
  const listed = await Promise.resolve().then(() => observed("file.status", client.file.status({ directory }))).then((files) => files.length, (error) => String(error?.message ?? error))
  return { worktree: paths.worktree, directory: paths.directory, status: status.map((item) => ({ file: item.file, status: item.status })), fileStatus: listed }
}

// A conformance check loads a fresh implementation to observe startup selection without replacing
// the live adapter's state. Querying the facade alone would keep its dependency cached.
export async function freshRuntimeProfile() {
  const fresh = await import(`./server.js?asked=${Date.now()}`)
  return { profile: fresh.CAPABILITIES.profile, version: fresh.CAPABILITIES.version }
}

// Every process starts on the profile of the runtime it is in, or of the pinned runtime.
useRuntime(startingVersion())
// Every NurelCode plugin and the TUI plugin import this module, in the runtime's server and in its
// terminal UI (each has an environment of its own): the first one to load gives the user's folders back.
restoreUserFolders(process.env)

export { browserHost } from "./browser-host.js"
