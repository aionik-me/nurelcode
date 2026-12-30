// Every command of nurelcode, its subcommands, the arguments each takes and the options each applies:
// one table, which the CLI (src/cli.js) checks a command line against before anything is read, and
// which the help (src/help.js) is held to by test (test/cli-commands.test.js). An option or argument a
// command does not take is refused, never dropped.

// Every option: the value it takes, as usage shows it (a trailing ... repeats), or true for a switch.
export const OPTIONS = {
  registry: "FILE", workspace: "DIR", help: true, version: true,
  agent: "NAME", "skip-checks": true, probe: true, runtime: "PATH", opencode: "PATH", "project-config": true, "no-status": true, "allow-all": true, "allow-older-runtime": true,
  session: "ID", continue: true, record: "DIR...", "run-minutes": "N", "outage-tries": "N",
  turns: "N", tokens: "N", retries: "N", overnight: true, research: true,
  model: "PROVIDER/ALIAS", "select-main": true, save: true,
  path: "FILE", url: "URL", provider: "NAME", "provider-kind": "KIND", kind: "KIND", description: "TEXT", icon: "GLYPH", color: "COLOR", avatar: "PACK",
  "prompt-file": "FILE", context: "TOKENS", "api-key-env": "NAME", disabled: true, reasoning: true, steps: "TURNS", "context-source": "SOURCE", "model-id": "ID",
  role: "ROLE", profile: "TEXT", specialties: "TAGS", assignment: "MODE", learning: "on|off", paths: "GLOB...", bash: "PATTERN...", "timeout-ms": "MS", "model-requests": "N", "tool-calls": "N",
  "key-env": "NAME", name: "NAME", main: true, coders: "N", creatives: "N", reviewers: "N", reviewer: true, council: "N", yes: true,
  free: true, tools: true, vision: true, search: "TEXT", limit: "N", sort: "KEY", alias: "NAME", offer: true, catalog: true, reset: true,
  order: "LIST", ignore: "LIST", fallbacks: "LIST", "allow-fallbacks": "on|off", "provider-sort": "KEY", "data-collection": "allow|deny", zdr: "on|off", "max-price": "PRICES", only: "LIST",
  show: true, default: true, runs: "N", "timeout-seconds": "N", "output-dir": "DIR",
  slots: "N", "main-slot": "ID", "agent-slot": "ID",
  "reasoning-retention": "MODE", "template-reasoning": "MODE", "repetition-guard": "MODE", "max-output": "TOKENS", thinking: "MODE", "thinking-gateway": "MODE",
  "thinking-wall": "MODE", temperature: "N", "top-p": "N", "top-k": "N", "min-p": "N",
  all: true, reason: "TEXT", text: "TEXT", resolve: "ID", lanes: true, lane: "KEY", token: "UUID", "assume-stopped": true, "test-gates": true, "test-gate": "ID",
  task: "ID", since: "WHEN", full: true, json: true, follow: true, "keep-days": "N", before: "DATE", days: "N", launches: "N", now: true,
  exchange: "DIR", peer: "NAME...", as: "NAME", merge: "MODE",
  streams: "N", exclude: "PATTERN...", delete: true, bwlimit: "KBPS", host: "HOST", "dry-run": true, "delete-branches": true,
  auto: "on|off", reserve: "TOKENS", image: "ID", "deadline-ms": "MS", "memory-mib": "MIB", cpus: "N",
  "worktree-setup": "COMMAND", "setup-timeout-ms": "MS", test: "COMMAND", artifact: "GLOB...", cache: "GLOB...", "review-rounds": "N", "rebase-review": "MODE",
  "queue-limit": "N", "test-concurrency": "N", "max-steps": "N", "max-continuations": "N", "max-task-minutes": "N", "stall-minutes": "N", "repeat-limit": "N",
  "cycle-limit": "N", "auto-pause": "on|off", "outage-minutes": "N", "wrap-up-minutes": "N", "session-days": "N", target: "WORD",
  concurrency: "VALUE...", "prefill-limit": "VALUE...", reconcile: "VALUE...", prefer: "VALUE...", reward: "VALUE...", "reward-prefer": "VALUE",
  "review-angles": "VALUE", "review-cadence": "VALUE", "task-profile": "VALUE...",
  "upload-limit-mb": "MB", "heavy-slots": "N", nice: "N", "wait-ms": "MS", heavy: "PATTERN...",
  candidate: "PATH", "plugin-modules": "DIR", keep: true, native: true, container: true,
  check: true, apply: true, to: "TAG", editor: "PROVIDER/ALIAS", idle: "MODE", "evidence-only": true, suggested: true,
  category: "NAME...", "data-loss": true, minutes: "N",
}

const SHORT = { help: "h", version: "v", session: "s", continue: "c" }

/** OPTIONS as node:util parseArgs takes them. */
export const PARSE_OPTIONS = Object.fromEntries(Object.entries(OPTIONS).map(([name, value]) => [name, {
  type: value === true ? "boolean" : "string", ...String(value).endsWith("...") ? { multiple: true } : {}, ...SHORT[name] ? { short: SHORT[name] } : {} }]))

// Every command takes these.
const GLOBAL = ["registry", "workspace", "help"]
// Options with a word the runtime also names a tool by (test/engine-boundary.test.js counts such
// literals), kept here alone: --task, a team task's id; --bash, a coder's allowed shell commands.
const TASK = "task"
const BASH = "bash"
// Taken but not offered: -v is version's other spelling, --opencode the old name of --runtime.
const HIDDEN = new Set(["version", "opencode"])

const AGENT_LIMITS = ["role", "profile", "specialties", "assignment", "learning", "paths", BASH, "timeout-ms", "model-requests", "tool-calls"]
const GENERATION = ["reasoning-retention", "template-reasoning", "repetition-guard", "max-output", "thinking", "thinking-gateway", "thinking-wall", "temperature", "top-p", "top-k", "min-p", "role"]
const TEAM_SET = ["worktree-setup", "artifact", "cache", "setup-timeout-ms", "test", "review-rounds", "rebase-review", "queue-limit", "test-concurrency", "max-steps", "max-continuations",
  "max-task-minutes", "stall-minutes", "repeat-limit", "cycle-limit", "merge", "target", "concurrency", "prefill-limit", "reconcile", "prefer", "reward", "reward-prefer", "review-angles",
  "review-cadence", "auto-pause", "outage-minutes", "wrap-up-minutes", "session-days", "task-profile"]
const RUNTIME = ["runtime", "opencode"]
export const GATEWAY_OPTIONS = ["coders", "creatives", "reviewers", "reviewer", "council", "yes"]
export const CONNECT_OPTIONS = ["key-env", "name", "main", ...GATEWAY_OPTIONS]

/**
 * The commands. A command or subcommand takes the arguments `args` names ([X] optional, X... repeats)
 * and the options `options` lists, beside GLOBAL. One with `subcommands` needs one of them, unless it
 * has a `default` (its first subcommand runs without one) or works without one itself (`bare`). machine:
 * it works on this machine or user, never on a project. own: it reads its own options and arguments
 * (src/host.js, src/project-clear.js, src/sessions.js, src/companion-ssh.js, src/collab-cli.js). passthrough: what follows
 * -- is the runtime's. hints: what a refused option's message adds.
 */
export const COMMANDS = {
  run: { options: ["agent", "skip-checks", "probe", ...RUNTIME, "project-config", "no-status", "allow-all", "allow-older-runtime", "session", "continue", "record", "run-minutes", "outage-tries"], passthrough: true,
    hints: { model: "A launch runs main as saved: choose it with nurelcode model select PROVIDER/ALIAS, or for one headless run pass it on: nurelcode run -- run --model PROVIDER/ALIAS MESSAGE",
      args: "To send one message headless: nurelcode run -- run MESSAGE" } },
  config: { options: [...RUNTIME, "allow-all"], passthrough: true },
  doctor: { options: ["probe", ...RUNTIME] },
  version: { options: ["version", ...RUNTIME], machine: true },
  migrate: { options: ["check", "yes"], machine: true },
  uninstall: { options: ["check", "yes"], machine: true },
  update: { options: ["check", "json", "apply", "to"], machine: true },
  help: { args: "[TOPIC...]", machine: true },
  init: { machine: true, hints: { "main-model": "init sets up no model server; add one with nurelcode endpoint add URL --main --model ID" } },
  registry: { machine: true, subcommands: { restore: { args: "[BACKUP]" } } },
  key: { machine: true, subcommands: { set: { args: "NAME" }, list: {}, remove: { args: "NAME", options: ["yes"] } } },
  shortcut: { machine: true, bare: true, subcommands: { add: { args: "NAME" }, remove: {} } },
  theme: { subcommands: { list: {}, set: { args: "THEME", hints: { args: "Use theme set THEME: each theme brings its own design" } }, glyphs: { args: "[TIER]" }, font: {}, test: { args: "[THEME]" }, check: { args: "FILE" } } },
  plugin: { default: true, subcommands: { list: {}, status: { args: "[NAME]" }, add: { args: "NAME", options: ["model", "native", "container"] }, remove: { args: "NAME" } } },
  assets: { machine: true, subcommands: { sync: { args: "[SOURCE]" } } },
  godot: { subcommands: { test: { args: "[PATH]" }, replay: { args: "[PATH]" } } },
  endpoint: { subcommands: { add: { args: "URL", options: ["name", "key-env", "model", "main", "provider-kind", ...GATEWAY_OPTIONS] } } },
  connect: { args: "[URL]", options: [...CONNECT_OPTIONS, "provider"], bare: true, subcommands: {
    capacity: { options: ["provider"] },
    loras: { options: ["provider"] },
    roles: { options: ["provider"], bare: true, subcommands: { set: { args: "ROLE ALIAS[,ALIAS]", options: ["provider"] } } },
  } },
  discover: { args: "PROVIDER", options: ["select-main"] },
  models: { subcommands: { sync: { options: ["catalog"] } } },
  catalog: { args: "PROVIDER [import|refresh] [ID]", options: ["free", "tools", "vision", "reasoning", "search", "limit", "sort", "context", "alias", "offer", "reset"] },
  routing: { subcommands: { show: { args: "[PROVIDER/ALIAS]" },
    set: { args: "PROVIDER/ALIAS", options: ["order", "only", "ignore", "fallbacks", "allow-fallbacks", "provider-sort", "data-collection", "zdr", "max-price"] } } },
  list: {},
  agents: {},
  agent: { subcommands: {
    select: { args: "NAME", options: ["default"] },
    add: { args: "NAME", options: ["path", "url", "model", "kind", "provider", "provider-kind", "description", "prompt-file", "context", "context-source", "api-key-env", "reasoning", "disabled", "steps", ...AGENT_LIMITS] },
    // The destination's settings without --url are refused by agent update itself, saying why.
    update: { args: "NAME", options: ["model", "default", "model-id", "url", "steps", "description", "prompt-file", "avatar", "icon", "color", ...AGENT_LIMITS,
      "provider", "provider-kind", "api-key-env", "context", "context-source", "reasoning"],
    hints: { kind: "An agent keeps its kind: agent remove and agent add change it.", disabled: "To turn an agent off: nurelcode deactivate NAME.", path: "agent update changes settings; --path is for agent add." } },
    remove: { args: "NAME" },
  } },
  team: { default: true, subcommands: {
    show: {},
    set: { options: TEAM_SET },
    accept: { args: "PROPOSAL" },
    reject: { args: "PROPOSAL", options: ["reason"] },
    reconcile: { options: ["resolve", "lanes", "lane", "token", "assume-stopped", "test-gates", "test-gate"] },
    prune: { options: [TASK, "dry-run", "delete-branches", "json"] },
    rehome: {},
    stats: { options: ["days", "json"] },
    pause: { options: ["reason"] },
    resume: {},
    log: { options: [TASK, "since", "full", "json", "follow"], bare: true, subcommands: { prune: { options: ["keep-days", "before"] } } },
  } },
  testing: { default: true, subcommands: { show: {}, init: {}, trust: {}, play: {}, baseline: { bare: true, subcommands: { approve: { args: "VIEW_ID" }, clear: {} } } } },
  desktop: { default: true, subcommands: { show: {}, browser: { args: "URL" }, folder: { args: "[DIR]" }, godot: { args: "[DIR]" },
    play: { args: "[DIR]" }, blender: { args: "[FILE]" }, gpu: {}, render: { args: "FILE" } } },
  machine: { default: true, subcommands: { show: {}, set: { options: ["upload-limit-mb", "heavy-slots", "nice", "wait-ms", "heavy"] } } },
  model: { subcommands: {
    select: { args: "PROVIDER/ALIAS", options: ["default"] },
    offer: { args: "PROVIDER/ALIAS" },
    withdraw: { args: "PROVIDER/ALIAS" },
    vision: { args: "PROVIDER/ALIAS [on|off|show]" },
    strengths: { args: "PROVIDER/ALIAS [TAG...]", options: ["show"] },
  } },
  effort: { default: true, subcommands: { show: { args: "[TARGET]" }, set: { args: "TARGET LEVEL", options: ["default"] }, reset: { args: "TARGET", options: ["default"] }, verify: { args: "[TARGET]" } } },
  goal: { default: true, subcommands: {
    show: {},
    list: {},
    reuse: { args: "ID" },
    swarm: { args: "on|off" },
    relentless: { args: "[on|off|status|queue|clear] [ID]", options: ["run-minutes", "turns", "tokens", "retries", "overnight", "research"] },
    accept: { args: "[PROPOSAL]", options: ["all", "reason"] },
    reject: { args: "[PROPOSAL]", options: ["all", "reason"] },
    undo: { args: "CHANGE" },
    confirm: { args: "GOAL:TOKEN", options: ["text"] },
  } },
  lessons: { default: true, subcommands: { list: {}, undo: { args: "CHANGE" }, accept: { args: "PROPOSAL|LESSON...", options: ["text"] }, reject: { args: "PROPOSAL", options: ["reason"] }, remove: { args: "LESSON..." } } },
  permissions: { default: true, subcommands: { show: {}, skip: { args: "on|off", options: ["yes"] }, list: {}, clear: {} } },
  production: { default: true, subcommands: {
    list: {},
    show: { args: "ID" },
    approve: { args: "ID", options: ["reason"] },
    deny: { args: "ID", options: ["reason"] },
    review: { args: "ID" },
    grant: { options: [TASK, "main", "category", "data-loss", "target", "minutes", "reason"] },
    revoke: { args: "GRANT" },
    approval: { args: "main|user|main-or-user|default", options: ["reason"] },
  } },
  tune: { options: ["model", "role", "editor", "record", "evidence-only", "keep", "suggested"], bare: true,
    subcommands: { show: { options: ["json"] }, log: { options: ["model", "json"] }, probe: { options: ["model", "record"] }, adopt: { options: ["model"] }, undo: { options: ["model"] }, set: { options: ["idle"] } } },
  generation: { default: true, subcommands: { show: { args: "[TARGET]" }, set: { args: "TARGET", options: GENERATION }, "guard-stops": { options: ["json"] } } },
  compaction: { default: true, subcommands: { show: {}, set: { options: ["auto", "reserve"] } } },
  rea: { default: true, subcommands: { show: {}, enable: { options: ["agent", "image", "deadline-ms", "memory-mib", "cpus"] }, disable: {}, archive: {} } },
  runtime: { machine: true, subcommands: { verify: { options: ["candidate", "plugin-modules", "only", "keep", "json"] } } },
  slots: { subcommands: { configure: { options: ["agent", "slots", "main-slot", "agent-slot"] } } },
  activate: { args: "SPECIALIST", options: ["model"] },
  deactivate: { args: "SPECIALIST" },
  context: { args: "[PROVIDER]", options: ["save"] },
  benchmark: { args: "NAME", options: ["runs", "timeout-seconds", "output-dir", "keep", ...RUNTIME] },
  cache: { default: true, subcommands: { show: { options: ["days", "json"] } } },
  timing: { options: ["days", "json"] },
  startup: { options: ["launches", "json"], machine: true },
  memory: { options: ["since", "now", "json"] },
  scan: { args: "[RANGE]", machine: true },
  transfer: { args: "SOURCE DEST", options: ["streams", "exclude", "bwlimit", "dry-run", "delete", "yes"], bare: true, subcommands: { list: {} } },
  bridge: { subcommands: { init: { options: ["exchange", "peer", "as", "merge"] }, show: {}, off: {} } },
  lock: { subcommands: { release: { args: "LOCK", options: ["host", "yes"] } } },
  host: { own: true },
  project: { own: true, subcommands: { clear: { own: true } } },
  sessions: { own: true, machine: true },
  ssh: { own: true, machine: true },
  remote: { own: true, machine: true },
  send: { own: true, machine: true },
  companion: { own: true, machine: true },
  collab: { own: true, machine: true },
}

// Commands that became others, refused with -h too, and help topics that are no command: what each says instead.
const REMOVED = {
  skin: "nurelcode skin is now part of themes: use nurelcode theme list, theme set THEME, theme glyphs, theme font, theme test or theme check FILE",
  browser: "nurelcode browser is now a plugin: use nurelcode plugin add browser [--native | --container], nurelcode plugin status browser or nurelcode plugin remove browser",
}
const ELSEWHERE = {
  ...REMOVED,
  council: "council: the council is not a command: nurelcode help council explains it, and /council in the app runs it",
  tmux: "tmux: tmux is not a NurelCode command: nurelcode help tmux explains keeping nurelcode running in it",
}

// These guides have no shell command. Their aliases work both with help TOPIC and TOPIC -h.
const GUIDES = {
  council: "council", tmux: "tmux", phone: "phone", mobile: "phone",
  gallery: "gallery", screens: "gallery", screenshots: "gallery", visual: "gallery",
  advisor: "advisor", talk: "voice", voice: "voice", speech: "voice", dictation: "voice",
  relentless: "relentless", research: "relentless",
  video: "video", videos: "video", media: "video", generate: "video", render: "video", studio: "video", lora: "video", loras: "video", workflow_video: "video",
}

export const guideTopic = (name) => Object.hasOwn(GUIDES, name) ? GUIDES[name] : undefined

/** Whether `name` is a command that works on the machine or user rather than a project. */
export const machineCommand = (name) => Object.hasOwn(COMMANDS, name) && COMMANDS[name].machine === true

/** Whether `name` is a command NurelCode no longer has, which its help is refused for too. */
export const removedCommand = (name) => Object.hasOwn(REMOVED, name)

/**
 * The command a command line names, checked against COMMANDS before anything runs: { path, node,
 * args } (path: the command's words, its default subcommand included; args: its arguments). Throws, with
 * the nearest real name or the command's own options and usage, on an unknown command or subcommand,
 * an argument too many or missing, an option it does not apply, or arguments after -- it has no use for.
 * options: the names of the options given; passthrough: whether -- came.
 */
export function checkCommand(positionals, options, { passthrough = false } = {}) {
  const [name] = positionals
  if (Object.hasOwn(ELSEWHERE, name) && !Object.hasOwn(COMMANDS, name)) throw new Error(ELSEWHERE[name])
  if (guideTopic(name)) throw new Error(`For the ${name} guide, run nurelcode help ${name}.`)
  if (!Object.hasOwn(COMMANDS, name)) throw new Error(`Unknown command: ${name}.${suggestion(name, Object.keys(COMMANDS))} nurelcode help lists every command.`)
  const found = descend([name], COMMANDS[name], positionals.slice(1))
  const shown = found.path.join(" ")
  if (found.node === COMMANDS.connect && found.args.length && options.includes("provider"))
    throw new Error("--provider selects an existing gateway. Use connect URL --name NAME to name a new one.")
  const accepted = new Set([...GLOBAL, ...found.node.options ?? []])
  const stray = options.find((option) => !accepted.has(option))
  if (stray) throw new Error(strayOption(stray, found))
  const spec = argumentSpec(found.node.args)
  if (found.args.length > spec.max) throw new Error(`${shown} takes ${spec.max ? `at most ${spec.max} argument${spec.max === 1 ? "" : "s"}` : "no arguments"}, not ${found.args.slice(spec.max).map((value) => JSON.stringify(value)).join(" ")}. ${found.node.hints?.args ?? `Use ${commandUsage(found.path)}`}`)
  if (found.args.length < spec.min) throw new Error(`${shown} needs ${spec.names.slice(found.args.length, spec.min).map((name) => name.replace(/\.\.\.$/, "")).join(" ")}. Use ${commandUsage(found.path)}`)
  if (passthrough && !found.node.passthrough) throw new Error(`${shown} takes nothing after --; only run passes arguments on to the runtime`)
  return found
}

// Help can stop at a parent command, even one that normally requires or defaults to a subcommand.
export function helpPath([name, ...rest]) {
  if (!Object.hasOwn(COMMANDS, name)) throw new Error(`Unknown help topic: ${name}. Run nurelcode -h for available commands.`)
  return descend([name], COMMANDS[name], rest, true).path
}

// The subcommand path positionals name under `node`, and the arguments left.
function descend(path, node, rest, help = false) {
  if (!node.subcommands || help && !rest.length) return { path, node, args: rest }
  const [next] = rest
  if (next !== undefined && Object.hasOwn(node.subcommands, next)) return descend([...path, next], node.subcommands[next], rest.slice(1), help)
  if (next === undefined && node.default) return descend([...path, Object.keys(node.subcommands)[0]], Object.values(node.subcommands)[0], rest)
  if (node.bare && (next === undefined || argumentSpec(node.args).max > 0)) return { path, node, args: rest }
  const choices = Object.keys(node.subcommands)
  if (help) throw new Error(`Unknown help topic: ${path.join(" ")} ${next}.${suggestion(next, choices)} Run nurelcode help ${path.join(" ")} for available subcommands.`)
  if (next === undefined) throw new Error(`${path.join(" ")} needs a subcommand: ${choices.map((choice) => commandUsage([...path, choice])).join(", ")}`)
  const named = choices.map((choice) => [...path, choice, ...node.subcommands[choice].args ? [node.subcommands[choice].args] : []].join(" "))
  throw new Error(`Unknown command: ${path.join(" ")} ${next}.${suggestion(next, choices)} Use ${named.length > 1 ? `${named.slice(0, -1).join(", ")} or ${named.at(-1)}` : named[0]}; nurelcode ${path.join(" ")} -h shows them.`)
}

// The refusal of an option `found` does not apply: where it applies instead, and what `found` takes.
function strayOption(option, found) {
  const where = everyPath().filter((entry) => entry.node.options?.includes(option)).map((entry) => entry.path.join(" "))
  const own = shownOptions(found.node)
  const takes = `${found.path.join(" ")} takes ${own.length ? own.map((name) => `--${name}`).join(", ") : "no options of its own"}.${found.node.hints?.[option] ? ` ${found.node.hints[option]}` : ""}`
  if (!where.length) return `Unknown option --${option}: ${takes}`
  return `--${option} applies to ${where.join(", ")}, not ${found.path.join(" ")}: ${takes}`
}

/** The options a command or subcommand offers in its usage: what it takes, but -v and the old --opencode. */
export const shownOptions = (node) => (node.options ?? []).filter((name) => !HIDDEN.has(name))

/** Every command and subcommand: { path, node }, in table order. */
export function everyPath(path = [], nodes = COMMANDS) {
  return Object.entries(nodes).flatMap(([name, node]) => [{ path: [...path, name], node }, ...node.subcommands ? everyPath([...path, name], node.subcommands) : []])
}

/** The usage of a command or subcommand by its words, as the table has it: nurelcode team prune [--task ID] … */
export function commandUsage(path) {
  const node = path.reduce((parent, word, index) => index ? parent.subcommands[word] : COMMANDS[word], undefined)
  const options = shownOptions(node).map((name) => OPTIONS[name] === true ? `[--${name}]` : `[--${name} ${OPTIONS[name].replace(/\.\.\.$/, "")}]${OPTIONS[name].endsWith("...") ? "..." : ""}`)
  return ["nurelcode", ...path, ...node.args ? [node.args] : [], ...options].join(" ")
}

// The arguments a spec such as "PROVIDER/ALIAS [TAG...]" takes: { min, max, names }.
function argumentSpec(args = "") {
  const names = args.split(" ").filter(Boolean)
  return { names, min: names.filter((item) => !item.startsWith("[")).length, max: names.some((item) => item.endsWith("...") || item.endsWith("...]")) ? Infinity : names.length }
}

// " Did you mean X?" for the choice nearest a mistyped `name`, when one is near enough.
function suggestion(name, choices) {
  const near = choices.map((choice) => ({ choice, distance: choice.startsWith(name) && name.length > 1 ? 0 : editDistance(name, choice) }))
    .filter((item) => item.distance <= Math.max(1, Math.floor(item.choice.length / 3))).sort((a, b) => a.distance - b.distance)[0]
  return near ? ` Did you mean ${near.choice}?` : ""
}

// The edits between two words, a swap of two letters side by side counting as one (prnue is prune's typo).
function editDistance(from, to) {
  const table = Array.from({ length: from.length + 1 }, (_, row) => Array.from({ length: to.length + 1 }, (_, column) => row ? column ? 0 : row : column))
  for (let row = 1; row <= from.length; row++) {
    for (let column = 1; column <= to.length; column++) {
      const swapped = row > 1 && column > 1 && from[row - 1] === to[column - 2] && from[row - 2] === to[column - 1]
      table[row][column] = Math.min(table[row - 1][column] + 1, table[row][column - 1] + 1, table[row - 1][column - 1] + (from[row - 1] === to[column - 1] ? 0 : 1),
        swapped ? table[row - 2][column - 2] + 1 : Infinity)
    }
  }
  return table[from.length][to.length]
}
