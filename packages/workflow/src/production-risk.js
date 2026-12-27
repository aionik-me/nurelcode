import { createHash } from "node:crypto"
import { homedir, hostname, tmpdir } from "node:os"
import path from "node:path"
import { RUNTIME } from "./engine/index.js"
import { escapeRegExp } from "./escape-regexp.js"
import { reservedName } from "./reserved-folder.js"

// The production guard's judgement: what a shell command can do to production, and which changed
// files can take an instance down. A command is production (main reviews it before it runs;
// src/production-guard.js), caution (worth a second look, never held: a local database reset, files
// moved out of the project) or none, which means no impact the rules recognise, never that it is
// certified safe. Deterministic rules over the words a command runs, plus the surfaces a project
// declares in .nurel/production.json (validateProduction): a command that touches a declared host,
// path or service is production, and a host is judged by what it is (a model server, a declared
// tunnel on localhost) before where it is. Exclusions hold only for folders the work owns: the
// task's worktree and the build and dependency folders inside the project. Precision matters more
// than coverage: a guard that flags local work teaches agents to ignore it.
// Not a shell: it reads quoting, comments, separators, pipelines, wrappers, redirections,
// here-documents, command substitutions and cd well enough to name what each command acts on. The
// package.json scripts an npm, pnpm, yarn or bun run names, and shell scripts a command runs, are read
// (never run) within a byte, file and depth budget, and their content hashes bound into a decision
// (inspected); a program it cannot read (a Python or Node script, a binary, a script chosen at run
// time) makes the answer uncertain, said in words, and production when the command also names a
// declared surface. Static reading cannot be complete for arbitrary programs. Known forms it does not
// see: shell aliases and functions defined elsewhere, Makefile and justfile recipes (judged by their
// target's name), what a tool's own config runs (a git hook, an npm config script-shell), commands an
// ssh option runs (ProxyCommand), and code in Node, Python and other programs. A library, not a plugin.

export const PRODUCTION_FILE = ".nurel/production.json"
// Bound into every decision: a change to these rules makes earlier decisions stale.
export const RULES_VERSION = 3
export const LEVELS = ["none", "caution", "production"]
// Said with every match that can stop a model server the team runs on.
export const INFERENCE_WARNING = "this can take your own models offline, including the one running this agent"
// What main weighs for a production step, its own or a coder's.
export const CHECKLIST = ["What can break: which service, site, database or data, and for whom", "Rollback: how it is undone (a backup, the previous release, a down migration)",
  "Verification: how you confirm it worked afterwards (a health check, a status page, a query)"]

const NONE = Object.freeze({ level: "none", inspected: [] })
// What reading scripts may cost per command: bytes read, files read and how deep scripts may call scripts.
const BUDGET = { bytes: 256 * 1024, files: 12, depth: 3, file: 64 * 1024 }
// Folders whose contents are rebuilt or downloaded again: deleting them loses nothing.
const BUILD = new Set(["node_modules", "dist", "build", "out", "target", ".next", ".nuxt", ".output", ".svelte-kit", ".astro", ".docusaurus", ".turbo", ".parcel-cache", ".cache", "coverage", ".nyc_output",
  "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".venv", "venv", ".tox", ".gradle", ".angular", ".expo", ".godot", "tmp", ".tmp", "temp", "storybook-static", ".vercel", ".netlify", ".wrangler"])
const TEMP = ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp", "/var/folders", "/private/var/folders"]
// Folders whose loss takes a machine or a home folder with it.
const CRITICAL = ["/", "/bin", "/boot", "/dev", "/etc", "/home", "/lib", "/opt", "/private", "/root", "/sbin", "/srv", "/usr", "/usr/local", "/var", "/Applications", "/Library", "/System", "/Users", "/Volumes"]
// Live service configuration on this machine: changing it changes a running server.
const SERVICE_CONFIG = ["/etc/nginx", "/etc/caddy", "/etc/apache2", "/etc/httpd", "/etc/haproxy", "/etc/systemd", "/lib/systemd", "/usr/lib/systemd", "/etc/supervisor", "/etc/init.d",
  "/etc/cron.d", "/etc/crontab", "/etc/hosts", "/etc/resolv.conf", "/etc/letsencrypt", "/Library/LaunchDaemons", "/Library/LaunchAgents", "/usr/local/etc/nginx", "/opt/homebrew/etc/nginx",
  "/usr/local/etc/caddy", "/opt/homebrew/etc/caddy", "/usr/local/etc/httpd", "/opt/homebrew/etc/httpd"]
const DATA_FILE = /\.(?:db|sqlite3?|csv|tsv|jsonl|ndjson|sql|parquet|dump|bak|xlsx)$/i
const ENV_FILE = /(?:^|\/)\.env(?:\.[\w.-]+)?$/
// Model servers and the processes NurelCode itself runs on.
const INFERENCE_NAME = /llama[-_.]?(?:server|cpp|cli)?|ollama|vllm|lm[-_ ]?studio|\blms\b|koboldcpp|text-generation|\btgi\b|exllama|sglang|mlx[-_]lm|litellm|nurel[-_]?gateway|tabbyapi|aphrodite/i
const INFERENCE_FILE = /\.(?:gguf|ggml|safetensors)$|(?:^|\/)\.ollama(?:\/|$)|(?:^|\/)\.lmstudio(?:\/|$)|(?:^|\/)\.config\/nurelcode(?:\/|$)|(?:^|\/)llama[-.]?(?:cpp|server)[^/]*\.(?:json|ya?ml|toml|ini|conf)$/i
const SELF_NAME = new RegExp(`^(?:node|bun|nurelcode|${RUNTIME.binary})$`)
const SERVER_NAME = /^(?:nginx|caddy|httpd|apache2?|haproxy|traefik|postgres(?:ql)?|postmaster|mysqld?|mariadbd?|redis-server|mongod|gunicorn|uvicorn|puma|unicorn|php-fpm.*|pm2|dockerd|containerd|java|supervisord)$/
// The API paths of model servers that run prompts; any other change to such a server is an admin call.
const INFERENCE_USE = /\/(?:v1\/)?(?:chat\/completions|completions|embeddings|responses|messages|generate|chat|tokenize|detokenize|infill|rerank|models)\/?$/
const INFERENCE_ADMIN = /\/(?:slots|props|api\/(?:delete|pull|push|create|copy|blobs)|sleep|wake_up|reset_prefix_cache|load|unload|admin|lora-adapters)\b/
const DB_URL = /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|sqlserver|mssql|cockroachdb|clickhouse|jdbc:[a-z]+):\/\/[^\s'"]+/gi
const PROD_ENV = /^(?:prod|production|live)$/i
const READ_ONLY = new Set(spaced("cat tail head less more grep egrep zgrep rg ls ll df du free uptime ps top htop journalctl uname whoami id hostname date stat which pwd echo printf" +
  " test true wc sort uniq awk cut netstat ss lsof vmstat iostat nvidia-smi sensors dmesg last w who env printenv file readlink realpath basename dirname" +
  " md5sum sha256sum ping dig nslookup host"))
// Credentials a command may carry, redacted wherever a command is stored or shown. A credential's key
// ends in what it names, so "max_tokens" or "tokenizer" is no key.
const CREDENTIAL_KEY = String.raw`[\w.-]*?(?:authorization|api(?:_|-)?key|(?:secret|private|access|client|signing)[_-]?key|token|secret|password|passwd|cookie|credentials?)`
const SECRETS =[[/(\/\/)[^/@\s'"]+@/g, "$1"], [/((?:authorization|x-api-key|api-key|cookie)\s*:\s*)(?:bearer\s+|basic\s+|token\s+)?[^\s'"]+/gi, "$1<redacted>"],
  [/((?:^|[\s'"])-{1,2}(?:password|passwd|pass|token|secret|api-key|apikey|key|auth)[= ])\S+/gi, "$1<redacted>"], [/(\b[A-Z0-9_]*(?:PASSWORD|PASSWD|TOKEN|SECRET|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY)[A-Z0-9_]*=)\S+/g, "$1<redacted>"],
  [/([?&](?:token|key|secret|password|sig|signature|access_token|api_key)=)[^&\s'"]+/gi, "$1<redacted>"], [/(\s-p)\S+/g, "$1<redacted>"],
  // A value under a key that names a credential, as JSON, YAML, a dict, an assignment or escaped JSON in
  // a string writes it ("api_key": "…", 'Authorization': 'Bearer …', password: …, client_secret="…"):
  // the whole value goes, its quotes kept, and so does one the text ends inside.
  [new RegExp(String.raw`((\\?["'])${CREDENTIAL_KEY}\2[ \t]*[:=][ \t]*|(?<![\w.-])${CREDENTIAL_KEY}(?::[ \t]+|[ \t]*=(?![=>])[ \t]*))(?:(\\?["'])(?:(?!\3)(?:\\.|[^\\\n]))*\3?|(?:(?:bearer|basic|token)[ \t]+)?[^\s'",;&}\]]+)`, "gi"),
    (match, key, keyQuote, quote = "") => `${key}${quote}<redacted>${quote}`],
  [/(\bbearer[ \t]+)[\w.~+/=-]{16,}/gi, "$1<redacted>"]]
// Wrappers whose command is the rest of the line, and the options that take a value.
const WRAPPERS = { sudo: "ugCDhprtU", doas: "u", nice: "n", ionice: "cnp", nohup: "", time: "", command: "", exec: "", builtin: "", caffeinate: "tw", stdbuf: "ioe", chronic: "", unbuffer: "" }

/**
 * A shell command's production risk: { level, category, reason, inference } (level none alone for
 * local work). context: { cwd, worktree (a coder's task worktree), workspace, production (the
 * validated .nurel/production.json), inference (the hosts, host:port, of the model servers the team
 * uses), dirty (whether the checkout has uncommitted work, for git reset --hard), home, temp }.
 */
export function classifyCommand(command, context = {}) {
  if (typeof command !== "string" || !command.trim()) return NONE
  const scope = { home: homedir(), temp: tmpdir(), ...context, cwd: context.cwd ?? context.worktree ?? context.workspace ?? process.cwd(),
    state: context.state ?? { inspected: new Map(), uncertain: [], bytes: 0, depth: 0 } }
  const found = commandsOf(command, scope.cwd, scope).map((item) => judge(item, scope)).filter((match) => match && match.level !== "none")
  const declared = touchesDeclared(command, scope.production)
  const ranked = found.map((match) => match.level === "caution" && declared && !match.readOnly
    ? { ...match, level: "production", reason: `${match.reason}; it touches ${declared}, declared in ${PRODUCTION_FILE}` } : match)
  // A program the guard cannot read, run against a declared surface, is reviewed: what it does there is unknown.
  const opaque = !ranked.some((match) => match.level === "production") && declared && scope.state.uncertain.length
    ? [production("remote", `${scope.state.uncertain[0]}, and it names ${declared}, declared in ${PRODUCTION_FILE}`)] : []
  const all = [...opaque, ...ranked]
  const top = all.find((match) => match.level === "production" && match.inference) ?? all.find((match) => match.level === "production") ?? all[0]
  if (context.state) return top ?? NONE
  const inspected = [...scope.state.inspected].map(([file, sha256]) => ({ file, sha256 }))
  const uncertain = scope.state.uncertain.length ? { uncertain: scope.state.uncertain.slice(0, 3).join("; ") } : {}
  if (!top) return { ...NONE, inspected, ...uncertain }
  return { level: top.level, category: top.category, reason: top.reason, inference: top.inference === true, ...scope.state.portStop ? { portStop: true } : {}, inspected, ...uncertain }
}

/**
 * A command, URL or text with its credentials (passwords, tokens, keys, URL user info, values under a
 * credential's key, quoted or not) replaced, for records, notices and logs.
 */
export function redactCommand(text) {
  return SECRETS.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), String(text ?? ""))
}

/** Whether a command might be git reset --hard, the one judgement that needs the checkout's state (context.dirty). */
export function needsDirtyState(command) {
  return typeof command === "string" && /\bgit\b[^\n;&|]*\breset\b[^\n;&|]*--hard/.test(command)
}

// Reuse the shell parser for integration checks. No script reader here, so
// inspecting an agent command never loads a file or runs a command.
export function inlineShellCommands(line, directory, { paths = false } = {}) {
  return commandsOf(line, directory, { paths, state: { inspected: new Map(), uncertain: [], depth: 0, bytes: 0 } })
}

// A literal assignment on its own line can name a checkout used by later
// copies. Resolve only a leading path variable defined in this command.
// No evaluation, process environment or edits to what the agent will run.
function resolveInlinePaths(items) {
  const paths = new Map()
  const resolve = (word) => word.replace(/^\$(?:\{(\w+)\}|(\w+))(?=\/|$)/, (raw, braced, plain) => paths.get(braced ?? plain) ?? raw)
  for (const item of items) {
    const assignments = item.words[0] === "export" ? item.words.slice(1) : item.words
    if (assignments.length && assignments.every((word) => /^[A-Za-z_]\w*=/.test(word))) {
      for (const assignment of assignments) {
        const at = assignment.indexOf("=")
        const name = assignment.slice(0, at)
        const value = resolve(assignment.slice(at + 1))
        if (value && value.length <= 4096 && !/[$`]/.test(value)) paths.set(name, value)
        else paths.delete(name)
      }
    }
    if (!paths.size) continue
    item.words = item.words.map(resolve)
    for (const entry of item.redirects) entry.target = resolve(entry.target)
  }
}

// The simple commands of a line, each { words, redirects, stdin, cwd, raw }: a cd earlier in the line
// moves where later ones run, and shells (bash -c, eval, a shell script it runs or sources) and command
// substitutions are read inside.
function commandsOf(line, cwd, scope, depth = 0) {
  if (depth > BUDGET.depth + 2) return []
  const parsed = parse(line)
  if (scope.paths && line.includes("$")) resolveInlinePaths(parsed.commands)
  const commands = []
  let here = cwd
  for (const item of parsed.commands) {
    const unwrapped = unwrap(item.words)
    const words = unwrapped.words
    const program = words.length ? path.basename(words[0]) : ""
    if (["cd", "pushd"].includes(program) && words[1] && !words[1].startsWith("-")) {
      const target = expand(words[1], { cwd: here, home: homedir(), temp: tmpdir() })
      if (target) here = path.resolve(here, target)
      continue
    }
    if (SHELLS.has(program) && words.includes("-c")) {
      commands.push(...commandsOf(words[words.indexOf("-c") + 1] ?? "", here, scope, depth + 1))
      continue
    }
    if (program === "eval") {
      commands.push(...commandsOf(words.slice(1).join(" "), here, scope, depth + 1))
      continue
    }
    // A shell script run or sourced is read as the commands it holds.
    const script = SHELLS.has(program) || ["source", "."].includes(program) ? words.slice(1).find((word) => !word.startsWith("-"))
      : /^(?:\.{0,2}\/|~\/)\S*\.(?:sh|bash|zsh)$/.test(words[0] ?? "") ? words[0] : undefined
    // A shell with no script runs what its input gives it: a here-document is read as its commands.
    if (SHELLS.has(program) && !script && item.stdin) {
      commands.push(...commandsOf(item.stdin, here, scope, depth + 1))
      continue
    }
    if (script) {
      const text = readScript(script, here, scope)
      if (text !== undefined) commands.push(...commandsOf(text, here, scope, depth + 1))
      if (words.length || item.redirects.length) commands.push({ ...item, words, env: { ...scope.inherited, ...item.env, ...unwrapped.env }, xargs: unwrapped.xargs, cwd: here, program })
      continue
    }
    const opaque = OPAQUE.test(program) && /[./]/.test(words[1] ?? "") && !words[1].startsWith("-") ? `${program} ${words[1]}` : /^(?:\.{0,2}\/)/.test(words[0] ?? "") ? words[0] : undefined
    if (opaque) scope.state.uncertain.push(`it runs ${opaque}, which the guard does not read`)
    if (/[$`]/.test(words[0] ?? "")) scope.state.uncertain.push("its program is chosen when it runs")
    // What the guard cannot read is a second look (judge): code an interpreter is given inline, a shell
    // or an interpreter that runs what is piped or redirected into it, a program chosen when it runs.
    const options = words.slice(1, words.slice(1).findIndex((word) => !word.startsWith("-")) + 1 || words.length)
    const indirect = /[$`]/.test(words[0] ?? "") ? "its program is chosen when it runs, which the guard cannot see"
      : OPAQUE.test(program) && (options.some((word) => /^(?:-[a-zA-Z]*[ceE]|--eval|--print|--command)$/.test(word)) || program === "php" && options.includes("-r"))
        ? `it runs ${program} code given on its command line, which the guard does not read`
      : (SHELLS.has(program) || OPAQUE.test(program)) && !script && options.length === words.length - 1 && (item.piped !== undefined || item.redirects.some((entry) => entry.op === "<") || item.stdin)
        ? `${program} runs what its input gives it, which the guard cannot read` : undefined
    if (words.length || item.redirects.length) commands.push({ ...item, words, env: { ...scope.inherited, ...item.env, ...unwrapped.env }, xargs: unwrapped.xargs, cwd: here, program, indirect })
  }
  return [...commands, ...parsed.nested.flatMap((text) => commandsOf(text, here, scope, depth + 1))]
}

const SHELLS = new Set(spaced("bash sh zsh dash ksh fish"))
// Interpreters whose script the guard does not read: what it does is uncertain.
const OPAQUE = /^(?:node|python[\d.]*|ruby|perl|php|deno|tsx|ts-node|bun|go|java|dotnet|Rscript|lua|osascript)$/

/**
 * A script's text as the guard reads it (scope.readFile, never run), its hash recorded in what the
 * decision is bound to; undefined, with the answer made uncertain, when it cannot be read within the
 * budget. A script already read in this command is not read again (a cycle).
 */
function readScript(file, cwd, scope, { optional = false } = {}) {
  const full = path.resolve(cwd, file.replace(/^~(?=\/)/, scope.home ?? homedir()))
  const state = scope.state
  if (state.inspected.has(full)) return ""
  if (state.depth >= BUDGET.depth || state.inspected.size >= BUDGET.files || /[$`*?]/.test(file)) {
    state.uncertain.push(`it runs ${file}, beyond what the guard reads`)
    return
  }
  const text = scope.readFile?.(full, BUDGET.file)
  if (text === undefined && optional) return
  if (typeof text !== "string" || state.bytes + text.length > BUDGET.bytes) {
    state.uncertain.push(`it runs ${file}, which the guard could not read`)
    return
  }
  state.bytes += text.length
  state.inspected.set(full, createHash("sha256").update(text).digest("hex"))
  return text
}

// The commands a script body runs, judged, with the script's depth counted; the environment the
// command that runs it set (NODE_ENV=production npm run migrate) holds inside it.
function judgeBody(body, cwd, scope, env = {}) {
  scope.state.depth += 1
  const inner = { ...scope, inherited: { ...scope.inherited, ...env } }
  try {
    return commandsOf(body, cwd, inner, scope.state.depth).map((item) => judge(item, inner)).filter((found) => found && found.level !== "none")
      .sort((a, b) => LEVELS.indexOf(b.level) - LEVELS.indexOf(a.level) || (b.inference ? 1 : 0) - (a.inference ? 1 : 0))[0]
  } finally { scope.state.depth -= 1 }
}

// Quoting, separators (; & && || | newlines, parentheses and braces), redirections with their targets,
// here-documents and here-strings (a command's stdin), comments, and $( ) and backquote bodies, which
// are returned apart (nested) and kept in the word as written.
function parse(line) {
  const commands = []
  const nested = []
  let current = { words: [], redirects: [], stdin: "", env: {}, raw: "" }
  let word = null
  let redirect = null
  const heredocs = []
  const endWord = () => {
    if (word === null) return
    if (redirect) {
      if (redirect.op.startsWith("<<") && redirect.op !== "<<<") heredocs.push({ command: current, delimiter: word, strip: redirect.op === "<<-" })
      else if (redirect.op === "<<<") current.stdin += `${word}\n`
      else current.redirects.push({ op: redirect.op, target: word })
      redirect = null
    } else current.words.push(word)
    word = null
  }
  const endCommand = () => {
    endWord()
    if (current.words.length || current.redirects.length || current.stdin) commands.push(current)
    current = { words: [], redirects: [], stdin: "", env: {}, raw: "" }
  }
  let i = 0
  while (i < line.length) {
    const char = line[i]
    current.raw += char
    if (char === "\\") {
      if (line[i + 1] === "\n") { i += 2; continue }
      word = (word ?? "") + (line[i + 1] ?? "")
      current.raw += line[i + 1] ?? ""
      i += 2
      continue
    }
    if (char === "'") {
      const end = line.indexOf("'", i + 1)
      const text = line.slice(i + 1, end === -1 ? line.length : end)
      word = (word ?? "") + text
      current.raw += text + "'"
      i = end === -1 ? line.length : end + 1
      continue
    }
    if (char === "\"") {
      let j = i + 1
      let text = ""
      while (j < line.length && line[j] !== "\"") {
        if (line[j] === "\\" && ["\"", "\\", "$", "`"].includes(line[j + 1])) { text += line[j + 1]; j += 2; continue }
        if (line[j] === "$" && line[j + 1] === "(") {
          const end = closing(line, j + 1)
          nested.push(line.slice(j + 2, end))
          text += line.slice(j, end + 1)
          j = end + 1
          continue
        }
        if (line[j] === "`") {
          const end = line.indexOf("`", j + 1)
          nested.push(line.slice(j + 1, end === -1 ? line.length : end))
          text += line.slice(j, end === -1 ? line.length : end + 1)
          j = end === -1 ? line.length : end + 1
          continue
        }
        text += line[j]
        j += 1
      }
      word = (word ?? "") + text
      current.raw += line.slice(i + 1, j + 1)
      i = j + 1
      continue
    }
    if (char === "$" && line[i + 1] === "(") {
      const end = closing(line, i + 1)
      nested.push(line.slice(i + 2, end))
      word = (word ?? "") + line.slice(i, end + 1)
      current.raw += line.slice(i + 1, end + 1)
      i = end + 1
      continue
    }
    if (char === "`") {
      const end = line.indexOf("`", i + 1)
      nested.push(line.slice(i + 1, end === -1 ? line.length : end))
      word = (word ?? "") + line.slice(i, end === -1 ? line.length : end + 1)
      current.raw += line.slice(i + 1, end === -1 ? line.length : end + 1)
      i = end === -1 ? line.length : end + 1
      continue
    }
    if (char === "#" && word === null) {
      const end = line.indexOf("\n", i)
      i = end === -1 ? line.length : end
      continue
    }
    if (char === " " || char === "\t") { endWord(); i += 1; continue }
    if (char === "\n") {
      endCommand()
      i += 1
      // Here-documents start on the line after their command, each up to its delimiter line.
      while (heredocs.length) {
        const doc = heredocs.shift()
        const lines = []
        while (i < line.length) {
          const end = line.indexOf("\n", i)
          const text = line.slice(i, end === -1 ? line.length : end)
          i = end === -1 ? line.length : end + 1
          if ((doc.strip ? text.replace(/^\t+/, "") : text) === doc.delimiter) break
          lines.push(text)
        }
        doc.command.stdin += `${lines.join("\n")}\n`
      }
      continue
    }
    if (";&|()".includes(char) || (char === "{" || char === "}") && word === null && [" ", "\t", "\n", ";", undefined].includes(line[i + 1])) {
      // &> and &>> redirect; any other & ends a command.
      if (char === "&" && line[i + 1] === ">") {
        endWord()
        const op = line[i + 2] === ">" ? "&>>" : "&>"
        redirect = { op }
        i += op.length
        continue
      }
      const before = current.raw
      endCommand()
      // A pipe hands the next command what this one names (lsof -ti :8080 | xargs kill).
      if (char === "|" && line[i + 1] !== "|") current.piped = before.slice(0, -1)
      i += (char === "&" || char === "|") && line[i + 1] === char ? 2 : 1
      continue
    }
    if (char === ">" || char === "<") {
      const fd = word !== null && /^\d$/.test(word) ? word : undefined
      if (fd !== undefined) word = null
      endWord()
      const op = [/^<<</, /^<<-/, /^<</, /^>>/, /^>\|/, /^>&/, /^<&/, /^>/, /^</].map((pattern) => pattern.exec(line.slice(i))?.[0]).find(Boolean)
      i += op.length
      current.raw += op.slice(1)
      // >&2 and 2>&1 duplicate a descriptor; they name no file.
      if ((op === ">&" || op === "<&") && /^\s*[\d-]/.test(line.slice(i))) {
        const match = /^\s*[\d-]+/.exec(line.slice(i))[0]
        i += match.length
        continue
      }
      redirect = { op: op === ">&" ? ">" : op, fd }
      continue
    }
    word = (word ?? "") + char
    i += 1
  }
  endCommand()
  return { commands, nested }
}

// The index of the parenthesis that closes the one at `open`, past quoted text.
function closing(line, open) {
  let depth = 0
  for (let i = open; i < line.length; i++) {
    if (line[i] === "'" || line[i] === "\"") {
      const end = line.indexOf(line[i], i + 1)
      i = end === -1 ? line.length : end
      continue
    }
    if (line[i] === "(") depth += 1
    if (line[i] === ")" && --depth === 0) return i
  }
  return line.length
}

// The command a line runs once environment assignments, sudo, nice, timeout, env, npx and the like
// are taken off: { words, env, xargs }. A program run through a package runner is named as itself
// (npx prisma, python -m alembic, node_modules/.bin/knex).
function unwrap(input) {
  const env = {}
  let words = [...input]
  let xargs = false
  for (let guard = 0; guard < 12 && words.length; guard++) {
    const assignment = /^([A-Za-z_][\w]*)=(.*)$/s.exec(words[0])
    if (assignment) { env[assignment[1]] = assignment[2]; words = words.slice(1); continue }
    const program = path.basename(words[0])
    if (Object.hasOwn(WRAPPERS, program)) { words = skipOptions(words.slice(1), WRAPPERS[program]); continue }
    if (program === "env") {
      let rest = words.slice(1)
      while (rest.length && (rest[0].startsWith("-") || rest[0].includes("="))) {
        if (rest[0].includes("=") && !rest[0].startsWith("-")) env[rest[0].slice(0, rest[0].indexOf("="))] = rest[0].slice(rest[0].indexOf("=") + 1)
        rest = rest.slice(["-u", "--unset", "-C", "--chdir", "-S"].includes(rest[0]) ? 2 : 1)
      }
      words = rest
      continue
    }
    if (program === "timeout" || program === "gtimeout") {
      const rest = skipOptions(words.slice(1), "sk")
      words = rest.slice(1)
      continue
    }
    if (program === "watch") { words = skipOptions(words.slice(1), "nd"); continue }
    if (program === "xargs") { xargs = true; words = skipOptions(words.slice(1), "IdEaLnPs"); continue }
    if (["npx", "bunx", "pnpx"].includes(program)) { words = words.slice(1).filter((word, index, all) => !(word.startsWith("-") && all.slice(0, index).every((item) => item.startsWith("-")))); continue }
    if (["pnpm", "yarn"].includes(program) && ["dlx", "exec"].includes(words[1])) { words = words.slice(2); continue }
    if (program === "npm" && words[1] === "exec") { words = words.slice(2).filter((word) => word !== "--"); continue }
    if (["uv", "poetry", "pipenv", "pdm", "rye", "hatch"].includes(program) && words[1] === "run") { words = words.slice(2); continue }
    if (program === "bundle" && words[1] === "exec") { words = words.slice(2); continue }
    if (/^python[\d.]*$/.test(program) && words[1] === "-m") { words = words.slice(2); continue }
    if (/^python[\d.]*$/.test(program) && /manage\.py$/.test(words[1] ?? "")) { words = ["manage.py", ...words.slice(2)]; continue }
    break
  }
  return { words, env, xargs }
}

// Words after a wrapper's own options; letters names the options that take a value.
function skipOptions(words, letters) {
  let index = 0
  while (index < words.length && words[index].startsWith("-") && words[index] !== "--") {
    const option = words[index]
    index += !option.startsWith("--") && option.length === 2 && letters.includes(option[1]) ? 2 : 1
  }
  return words[index] === "--" ? words.slice(index + 1) : words.slice(index)
}

// The rule for one simple command, or undefined when it does nothing the guard weighs.
function judge(item, outer) {
  const scope = item.cwd && item.cwd !== outer.cwd ? { ...outer, cwd: item.cwd } : outer
  const program = item.program
  const args = item.words.slice(1)
  const rule = RULES[program] ?? (/^(?:mkfs|mke2fs)/.test(program) ? RULES.mkfs : undefined)
  const own = rule?.(args, item, scope)
  const others = [writes(item, scope), databaseUrl(item, scope, Boolean(rule && DATABASE_CLIENTS.has(program))), item.indirect && caution("indirect", item.indirect)]
  return [own, ...others].filter(Boolean).sort((a, b) => LEVELS.indexOf(b.level) - LEVELS.indexOf(a.level) || (b.inference ? 1 : 0) - (a.inference ? 1 : 0))[0]
}

const match = (level, category, reason, extra = {}) => ({ level, category, reason, ...extra })
const production = (category, reason, extra) => match("production", category, reason, extra)
const caution = (category, reason, extra) => match("caution", category, reason, extra)
const inference = (reason) => production("inference", `${reason}: ${INFERENCE_WARNING}`, { inference: true })

// Where a path a command names lies: tmp (a shared temp folder), build (a rebuilt or downloaded folder
// inside the project), worktree (the coder's own), workspace, critical (a system or home folder, the
// project itself, its history or NurelCode's records), declared (in production.json), inference (model
// files and model server configuration), service (live server configuration), outside, or unknown (an
// unexpanded variable). A symlink is judged where it leads (scope.realpath), except a link a
// non-recursive deletion removes, which is judged where it sits; follow says which.
function locate(word, scope, { follow = true } = {}) {
  const expanded = expand(word, scope)
  if (expanded === undefined) return { kind: "unknown", path: word }
  // A glob deletes what its folder holds: rm -rf dir/* empties dir.
  const fixed = expanded.replace(/(?:^|\/)[^/]*[*?[][^/]*$/, "") || (expanded.startsWith("/") ? "/" : ".")
  const resolved = path.resolve(scope.cwd, fixed)
  const glob = fixed !== expanded
  const leads = follow || glob || /\/$/.test(expanded)
  const full = scope.realpath ? leads ? scope.realpath(resolved) : path.join(scope.realpath(path.dirname(resolved)), path.basename(resolved)) : resolved
  if (declaredPath(full, scope) || declaredPath(resolved, scope)) return { kind: "declared", path: full }
  if (INFERENCE_FILE.test(full)) return { kind: "inference", path: full }
  if (SERVICE_CONFIG.some((root) => within(full, root))) return { kind: "service", path: full }
  const workspace = scope.workspace && path.resolve(scope.workspace)
  const worktree = scope.worktree && path.resolve(scope.worktree)
  // .git, .nurel and its team records, named in any case: on macOS's volumes .GIT is .git.
  const inNurel = workspace ? path.relative(workspace, full).split(path.sep) : []
  if ([...CRITICAL, scope.home, workspace].filter(Boolean).some((root) => full === root) || reservedName(full.split(path.sep).at(-1), [".git"]) && !(worktree && within(full, worktree))
    || reservedName(inNurel[0], [".nurel"]) && (inNurel.length === 1 || reservedName(inNurel[1], ["team"]) && !(worktree && within(full, worktree))))
    return { kind: "critical", path: full }
  if (worktree && within(full, worktree)) return { kind: full === worktree ? "worktree-root" : "worktree", path: full }
  const owned = [worktree, workspace].filter(Boolean).find((root) => within(full, root))
  if (owned && path.relative(owned, full).split(path.sep).some((segment) => BUILD.has(segment))) return { kind: "build", path: full }
  if (workspace && within(full, workspace)) return { kind: "workspace", path: full }
  if ([...TEMP, scope.temp].filter(Boolean).some((root) => within(full, path.resolve(root)) && full !== path.resolve(root))) return { kind: "tmp", path: full }
  return { kind: "outside", path: full }
}

// A word as the shell would expand its home, working folder and temp references; undefined when it
// holds any other variable or a command substitution, whose value the guard cannot know.
function expand(word, scope) {
  const value = word.replace(/^~(?=\/|$)/, scope.home ?? homedir()).replace(/\$\{?HOME\}?/g, scope.home ?? homedir()).replace(/\$\{?PWD\}?/g, scope.cwd ?? ".")
    .replace(/\$\{?TMPDIR\}?/g, scope.temp ?? tmpdir())
  return /[$`]/.test(value) ? undefined : value
}

function within(file, root) {
  const relative = path.relative(root, file)
  return relative === "" || !relative.startsWith("..") && !path.isAbsolute(relative)
}

function declaredPath(full, scope) {
  const paths = scope.production?.paths ?? []
  return paths.some((pattern) => pattern.startsWith("/") || pattern.startsWith("~") ? within(full, path.resolve(pattern.replace(/^~/, scope.home ?? homedir())).replace(/\/\*.*$/, ""))
    : scope.workspace && globMatch(path.relative(path.resolve(scope.workspace), full), pattern))
}

/**
 * Whether a file is a production path the project declares: an absolute live file or folder on this
 * machine, or one of the project's declared deploy paths. context: { workspace, production, home }.
 */
export function declaredFile(file, context) {
  return declaredPath(path.resolve(context.workspace, file), context)
}

/** Whether a relative path matches a declared glob: * stays within a folder, ** spans folders, and a plain folder name holds everything under it. */
export function globMatch(file, pattern) {
  const normal = pattern.replace(/^\.\//, "").replace(/\/+$/, "")
  if (!/[*?]/.test(normal)) return file === normal || file.startsWith(`${normal}/`)
  const source = normal.split("**").map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")).join(".*")
  return new RegExp(`^${source.replace(/\.\*\//g, "(?:.*/)?")}$`).test(file)
}

// What a declared host, URL or service a command names reads as, or undefined.
function touchesDeclared(command, declared) {
  if (!declared) return
  const words = command.toLowerCase()
  const host = [...(declared.hosts ?? []).map((entry) => entry.replace(/:\d+$/, "")), ...(declared.urls ?? []).map((url) => hostOf(url))].filter((entry) => entry && !localHost(entry)).find((item) => new RegExp(`(?:^|[^\\w.-])${escapeRegExp(item.toLowerCase())}(?:$|[^\\w.-])`).test(words))
  if (host) return `the production host ${host}`
  const service = (declared.services ?? []).find((name) => new RegExp(`(?:^|[^\\w.-])${escapeRegExp(name.toLowerCase())}(?:$|[^\\w.-])`).test(words))
  if (service) return `the production service ${service}`
}

function hostOf(url) {
  try { return new URL(/^[a-z][\w+.-]*:\/\//i.test(url) ? url : `http://${url}`).hostname.replace(/^\[|\]$/g, "") } catch { return undefined }
}

/** Whether a host (a name or address, optionally with :port) is this machine. A bare name without dots, such as a compose service, counts as local. */
export function localHost(host) {
  const raw = String(host ?? "").toLowerCase()
  const name = raw.startsWith("[") ? raw.replace(/^\[([^\]]*)\](?::\d+)?$/, "$1") : (raw.match(/:/g) ?? []).length === 1 ? raw.replace(/:\d+$/, "") : raw
  return !name || name === "localhost" || name.endsWith(".localhost") || /^127\./.test(name) || name === "::1" || name === "0.0.0.0" || name === "host.docker.internal"
    || name === hostname().toLowerCase() || !name.includes(".") && !name.includes(":")
}

// What a host (with its port when given) is: declared (production.json names it, with or without its
// port: a database tunnel on localhost can be production), inference (a model server the team uses,
// local or not), local or remote. What it is comes before where it is.
function hostKind(host, scope, port) {
  const name = String(host ?? "").toLowerCase().replace(/^\[|\]$/g, "")
  const address = port ? `${name}:${port}` : name
  const named = (entries) => entries.filter(Boolean).map((entry) => entry.toLowerCase()).some((entry) => entry === address || entry === name || !/:\d+$/.test(entry) && entry === name)
  const declared = [...scope.production?.hosts ?? [], ...(scope.production?.urls ?? []).map((url) => hostWithPort(url))]
  if (named(declared) || declared.some((entry) => entry && port === undefined && entry.toLowerCase().replace(/:\d+$/, "") === name && !localHost(name))) return "declared"
  const servers = scope.inference ?? []
  if (named(servers) || port === undefined && servers.some((entry) => entry.toLowerCase().replace(/:\d+$/, "") === name && !localHost(name))) return "inference"
  return localHost(name) ? "local" : "remote"
}

function hostWithPort(url) {
  try {
    const parsed = new URL(/^[a-z][\w+.-]*:\/\//i.test(url) ? url : `http://${url}`)
    return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname
  } catch { return undefined }
}

// Redirections and copies onto files: data and env files truncated outside temp and build folders,
// live service configuration, model files and declared paths.
function writes(item, scope) {
  const targets = item.redirects.filter((redirect) => [">", ">|", "&>"].includes(redirect.op) && redirect.target !== "/dev/null" && !/^\/dev\/(?:stdout|stderr|fd\/)/.test(redirect.target))
    .map((redirect) => ({ word: redirect.target, truncates: true }))
  const appended = item.redirects.filter((redirect) => [">>", "&>>"].includes(redirect.op)).map((redirect) => ({ word: redirect.target, truncates: false }))
  const named = ["tee", "cp", "install", "ln", "sed", "truncate", "dd"].includes(item.program) ? destinations(item) : []
  for (const target of [...targets, ...appended, ...named]) {
    const where = locate(target.word, scope)
    if (where.kind === "declared") return production("data-loss", `writes ${where.path}, declared in ${PRODUCTION_FILE}`)
    if (where.kind === "inference") return inference(`writes the model server file ${where.path}`)
    if (where.kind === "service") return production("service", `changes live server configuration in ${where.path}`)
    if (!target.truncates) continue
    if (["tmp", "build", "worktree", "worktree-root"].includes(where.kind)) continue
    if (DATA_FILE.test(where.path) || ENV_FILE.test(where.path)) return caution("data-loss", `overwrites the data file ${where.path}; its earlier content is lost`)
  }
}

// The files tee, cp, install, ln, sed -i, truncate and dd write.
function destinations(item) {
  const args = item.words.slice(1)
  const plain = args.filter((word) => !word.startsWith("-"))
  if (item.program === "tee") return plain.map((word) => ({ word, truncates: !args.includes("-a") && !args.includes("--append") }))
  if (item.program === "sed") return args.some((word) => /^-[a-zA-Z]*i/.test(word) || word.startsWith("--in-place")) ? plain.slice(1).map((word) => ({ word, truncates: false })) : []
  if (item.program === "truncate") return plain.map((word) => ({ word, truncates: true }))
  if (item.program === "dd") return args.filter((word) => word.startsWith("of=")).map((word) => ({ word: word.slice(3), truncates: true }))
  return plain.length > 1 ? [{ word: plain.at(-1), truncates: false }] : []
}

// A non-local database URL anywhere in a command's words or environment: tests or scripts run
// against it act on that database. A database client judges its own target (DATABASE_CLIENTS).
function databaseUrl(item, scope, client) {
  if (client) return
  const text = [...item.words, ...Object.values(item.env)].join(" ")
  const remote = [...text.matchAll(DB_URL)].map((found) => found[0]).find((url) => !["local"].includes(hostKind(hostOf(url.replace(/^jdbc:/, "")), scope)))
  return remote ? production("database", `runs against the non-local database ${redactUrl(remote)}`) : undefined
}

/** A URL without its credentials, for notes and logs. */
export function redactUrl(url) {
  return url.replace(/\/\/[^/@\s]*@/, "//")
}

const DATABASE_CLIENTS = new Set(["psql", "mysql", "mariadb", "sqlite3", "redis-cli", "mongosh", "mongo", "dropdb", "dropuser", "pg_restore", "mysqladmin", "cockroach", "clickhouse-client"])
const MUTATING_SQL = /\b(?:insert|update|delete|drop|alter|create|truncate|grant|revoke|merge|replace|rename|copy\s+\w+\s+from|vacuum\s+full)\b/i
const KUBE_LOCAL = /^(?:kind-|minikube|docker-desktop|docker-for-desktop|k3d-|rancher-desktop|orbstack|colima)/
const DOCKER_LOCAL = /^(?:default|desktop-linux|colima|orbstack|rancher-desktop|docker-desktop)$/
const CLOUD_VERB = /^(?:create|delete|destroy|put|update|terminate|stop|start|reboot|restart|modify|attach|detach|remove|run-instances|invoke|deploy|restore|reset|revoke|authorize|associate|disassociate|register|deregister|import|change|set|enable|disable|cancel|purge|replace|publish|upload|batch-delete|batch-write|execute|rotate|scale|resize|patch|rollback|apply|undelete|promote|swap|move|rename|rebuild|power-off|power-cycle|shutdown|failover|add|add-.+|remove-.+|set-.+)(?:-.+)?$/
const DEPLOY_SCRIPT = /^(?:deploy|release|publish|promote|rollback|ship)(?::.*)?$|^.+:(?:prod|production|live)$|^prod(?:uction)?(?::.*)?$/
const MIGRATE_SCRIPT = /^(?:migrate|migration|db:migrate|db:push|db:deploy|db:reset|db:drop|db:seed|seed)(?::.*)?$/

// A program's own rule: (args, item, scope) => a match or undefined.
const RULES = {
  rm: (args, item, scope) => deletion(args.filter((word) => !word.startsWith("-") || word === "-"), args.some((word) => /^-[a-zA-Z]*[rR]/.test(word) || word === "--recursive"), item, scope),
  rmdir: () => undefined,
  dd: (args) => args.some((word) => /^of=\/dev\/(?!null$|stdout$|stderr$|fd\/)/.test(word)) ? production("data-loss", `dd writes straight onto the device ${args.find((word) => word.startsWith("of=")).slice(3)}, erasing it`) : undefined,
  unlink: (args, item, scope) => deletion(args, false, item, scope),
  shred: (args, item, scope) => deletion(args.filter((word) => !word.startsWith("-")), false, item, scope, true),
  find: (args, item, scope) => {
    const deletes = args.includes("-delete") || args.some((word, index) => ["-exec", "-execdir", "-ok"].includes(word) && ["rm", "shred", "unlink"].includes(path.basename(args[index + 1] ?? "")))
    if (!deletes) return
    const start = args.slice(0, Math.max(0, args.findIndex((word) => /^[-(!]/.test(word))) || args.length).filter((word) => !word.startsWith("-"))
    // A find that picks what it deletes (-name, -type, -mtime) deletes inside the folder, not the folder.
    const picks = args.some((word) => /^-(?:i?name|i?path|type|mtime|mmin|newer|size|regex|empty)$/.test(word))
    return deletion(start.length ? start : ["."], true, item, scope, false, picks)
  },
  mv: (args, item, scope) => {
    const plain = args.filter((word) => !word.startsWith("-"))
    if (plain.length < 2) return
    const sources = plain.slice(0, -1).map((word) => locate(word, scope))
    const target = locate(plain.at(-1), scope)
    const moved = sources.find((where) => ["declared", "inference", "service", "critical"].includes(where.kind))
    if (moved?.kind === "inference") return inference(`moves the model server file ${moved.path}`)
    if (moved?.kind === "service") return production("service", `moves live server configuration ${moved.path}`)
    if (moved) return production("data-loss", `moves ${moved.path}${moved.kind === "declared" ? `, declared in ${PRODUCTION_FILE}` : ", a folder a system or project depends on"}`)
    if (["declared", "inference", "service"].includes(target.kind)) return target.kind === "inference" ? inference(`replaces the model server file ${target.path}`)
      : production(target.kind === "service" ? "service" : "data-loss", `writes over ${target.path}`)
    const project = (where) => ["workspace", "worktree", "worktree-root"].includes(where.kind)
    if (sources.some(project) && ["outside", "unknown"].includes(target.kind)) return caution("data-loss", `moves project files out of the project to ${target.path}; check each lands where intended`)
    if (sources.some((where) => where.kind === "outside") && !["tmp", "build"].includes(target.kind)) return caution("data-loss", "moves files outside the project; check the source and destination")
    if (sources.some((where) => where.kind === "unknown") || item.xargs) return caution("data-loss", "moves files named by a variable or another command; check what it expands to")
  },
  rsync: (args, item, scope) => {
    const plain = args.filter((word) => !word.startsWith("-"))
    const remote = plain.map((word, index) => ({ word, index, host: /^(?:[\w.-]+@)?([\w.-]+|\[[^\]]+\]):/.exec(word)?.[1] })).filter((entry) => entry.host && !/^[a-z]:$/i.test(`${entry.host}:`))
    const destination = remote.find((entry) => entry.index === plain.length - 1)
    if (destination && hostKind(destination.host, scope) !== "local") return remoteMatch(destination.host, scope, `copies files to ${destination.host}`)
    const deletes = args.some((word) => word.startsWith("--delete") || word === "--remove-source-files")
    if (remote.length && remote.some((entry) => hostKind(entry.host, scope) !== "local")) return caution("remote", `copies files from ${remote[0].host}`, { readOnly: true })
    if (!deletes || plain.length < 2) return
    const where = locate(plain.at(-1), scope)
    if (["outside", "critical", "declared", "service", "inference"].includes(where.kind)) return production("data-loss", `mirrors with --delete into ${where.path}, deleting what the source lacks`)
    if (["workspace", "unknown"].includes(where.kind)) return caution("data-loss", `mirrors with --delete into ${where.path}, deleting what the source lacks`)
  },
  scp: (args, item, scope) => {
    const plain = skipOptions(args, "cFiJlPoS").filter((word) => !word.startsWith("-"))
    const hosts = plain.map((word, index) => ({ index, host: /^(?:scp:\/\/)?(?:[\w.-]+@)?([\w.-]+|\[[^\]]+\]):/.exec(word)?.[1] })).filter((entry) => entry.host && hostKind(entry.host, scope) !== "local")
    const destination = hosts.find((entry) => entry.index === plain.length - 1)
    if (destination) return remoteMatch(destination.host, scope, `copies files to ${destination.host}`)
    if (hosts.length) return caution("remote", `copies files from ${hosts[0].host}`, { readOnly: true })
  },
  sftp: (args, item, scope) => {
    const host = skipOptions(args, "BbcDFiJlPRSso").find((word) => !word.startsWith("-"))?.replace(/^[\w.-]+@/, "").replace(/:.*$/, "")
    return host && hostKind(host, scope) !== "local" ? remoteMatch(host, scope, `opens a file session on ${host}`) : undefined
  },
  ssh: (args, item, scope) => sshMatch(args, scope),
  mosh: (args, item, scope) => {
    const host = args.find((word) => !word.startsWith("-"))?.replace(/^[\w.-]+@/, "")
    return host && hostKind(host, scope) !== "local" ? remoteMatch(host, scope, `opens a session on ${host}`) : undefined
  },
  git: (args, item, scope) => gitMatch(args, item, scope),
  psql: (args, item, scope) => sqlClient(args, item, scope, { host: ["-h", "--host"], port: ["-p", "--port"], command: ["-c", "--command"], file: ["-f", "--file"], url: true }),
  mysql: (args, item, scope) => sqlClient(args, item, scope, { host: ["-h", "--host"], port: ["-P", "--port"], command: ["-e", "--execute"], file: [], url: false }),
  mariadb: (args, item, scope) => RULES.mysql(args, item, scope),
  cockroach: (args, item, scope) => args[0] === "sql" ? sqlClient(args.slice(1), item, scope, { host: ["--host"], port: ["--port"], command: ["-e", "--execute"], file: ["-f", "--file"], url: true }) : undefined,
  "clickhouse-client": (args, item, scope) => sqlClient(args, item, scope, { host: ["-h", "--host"], port: ["--port"], command: ["-q", "--query"], file: [], url: false }),
  sqlite3: (args, item, scope) => {
    const plain = args.filter((word) => !word.startsWith("-"))
    const sql = [...plain.slice(1), item.stdin].join("\n")
    if (!destructiveSql(sql)) return
    const where = plain[0] ? locate(plain[0], scope) : { kind: "tmp" }
    if (["tmp", "build", "worktree", "worktree-root"].includes(where.kind)) return
    if (where.kind === "declared") return production("database", `${destructiveSql(sql)} in ${where.path}, declared in ${PRODUCTION_FILE}`)
    return caution("database", `${destructiveSql(sql)} in the database ${where.path}`)
  },
  dropdb: (args, item, scope) => databaseHost(optionValue(args, ["-h", "--host"]) ?? item.env.PGHOST, scope, "drops a database", optionValue(args, ["-p", "--port"]) ?? item.env.PGPORT),
  dropuser: (args, item, scope) => databaseHost(optionValue(args, ["-h", "--host"]) ?? item.env.PGHOST, scope, "drops a database user", optionValue(args, ["-p", "--port"]) ?? item.env.PGPORT),
  pg_restore: (args, item, scope) => args.some((word) => ["-c", "--clean"].includes(word))
    ? databaseHost(optionValue(args, ["-h", "--host"]) ?? hostOf(optionValue(args, ["-d", "--dbname"]) ?? "") ?? item.env.PGHOST, scope, "restores over a database, dropping its objects first") : undefined,
  mysqladmin: (args, item, scope) => args.includes("drop") || args.includes("shutdown") ? databaseHost(optionValue(args, ["-h", "--host"]), scope, args.includes("drop") ? "drops a database" : "shuts a database server down") : undefined,
  "redis-cli": (args, item, scope) => {
    const url = optionValue(args, ["-u"])
    const host = optionValue(args, ["-h"]) ?? (url ? hostOf(url) : undefined)
    const port = optionValue(args, ["-p"]) ?? (url ? hostWithPort(url)?.split(":")[1] : undefined)
    const words = args.map((word) => word.toLowerCase())
    const flush = words.find((word) => ["flushall", "flushdb", "shutdown"].includes(word))
    if (flush) return databaseHost(host, scope, flush === "shutdown" ? "shuts a Redis server down" : `${flush.toUpperCase()} deletes every key`, port)
    const remote = hostKind(host ?? "localhost", scope, port) !== "local"
    if (remote && words.some((word) => ["del", "set", "config", "unlink", "expire", "hset", "lpush", "rpush", "sadd", "zadd", "rename", "eval", "script", "debug", "migrate", "restore"].includes(word)))
      return production("database", `changes keys on the Redis server ${host}`)
  },
  mongosh: (args, item, scope) => {
    const target = args.find((word) => /^mongodb(?:\+srv)?:\/\//.test(word)) ?? optionValue(args, ["--host"])
    const script = [optionValue(args, ["--eval"]) ?? "", item.stdin].join("\n")
    const destructive = /dropDatabase\s*\(|\.drop\s*\(|deleteMany\s*\(\s*\{\s*\}\s*\)|\.remove\s*\(\s*\{\s*\}\s*\)/.test(script)
    const remote = target && hostKind(hostOf(target), scope) !== "local"
    if (destructive) return databaseHost(target ? hostOf(target) : undefined, scope, "drops or empties MongoDB data")
    if (remote && !script.trim()) return production("database", `opens a shell on the MongoDB server ${redactUrl(target)}`)
    if (remote && /\b(?:insert|update|delete|drop|create|rename|replace)\w*\s*\(/i.test(script)) return production("database", `changes data on the MongoDB server ${redactUrl(target)}`)
  },
  mongo: (args, item, scope) => RULES.mongosh(args, item, scope),
  "kill-port": (args, item, scope) => args.length ? portStop(scope) : undefined,
  fuser: (args, item, scope) => args.some((arg) => arg === "--kill" || /^-[a-zA-Z]*k/.test(arg))
    && args.some((arg) => /\/(?:tcp|udp)\b|^(?:tcp|udp)$/.test(arg)) ? portStop(scope) : undefined,
  kill: (args, item, scope) => processMatch(args.filter((word) => !/^-/.test(word)), item, scope, "kill"),
  pkill: (args, item, scope) => processMatch(skipOptions(args, "gGPstUu").filter((word) => !word.startsWith("-")), item, scope, "pkill"),
  killall: (args, item, scope) => processMatch(skipOptions(args, "suo").filter((word) => !word.startsWith("-")), item, scope, "killall"),
  systemctl: (args, item, scope) => {
    const plain = args.filter((word) => !word.startsWith("-"))
    const verb = plain[0]
    if (!spaced("start stop restart reload try-restart reload-or-restart kill disable enable mask unmask isolate daemon-reload edit revert set-property").includes(verb)) return
    return serviceMatch(plain.slice(1), scope, `systemctl ${verb}`)
  },
  service: (args, item, scope) => ["stop", "restart", "reload", "force-reload", "start"].includes(args[1]) ? serviceMatch([args[0]], scope, `service ${args[1]}`) : undefined,
  launchctl: (args, item, scope) => ["unload", "load", "bootout", "bootstrap", "kickstart", "stop", "start", "kill", "remove", "disable", "enable"].includes(args[0])
    ? serviceMatch(args.slice(1).filter((word) => !word.startsWith("-")), scope, `launchctl ${args[0]}`) : undefined,
  pm2: (args, item, scope) => ["restart", "stop", "reload", "delete", "kill", "start", "scale", "update", "flush"].includes(args[0])
    ? serviceMatch(args.slice(1).filter((word) => !word.startsWith("-")), scope, `pm2 ${args[0]}`) : undefined,
  supervisorctl: (args, item, scope) => {
    const plain = args.filter((word) => !word.startsWith("-"))
    return ["restart", "stop", "reload", "shutdown", "remove", "start", "update"].includes(plain[0]) ? serviceMatch(plain.slice(1), scope, `supervisorctl ${plain[0]}`) : undefined
  },
  brew: (args, item, scope) => args[0] === "services" && ["restart", "stop", "start", "kill", "cleanup"].includes(args[1]) ? serviceMatch(args.slice(2).filter((word) => !word.startsWith("-")), scope, `brew services ${args[1]}`, true) : undefined,
  nginx: (args) => args.includes("-s") && ["reload", "stop", "quit", "reopen"].includes(args[args.indexOf("-s") + 1]) ? production("service", `nginx -s ${args[args.indexOf("-s") + 1]} acts on the running web server`) : undefined,
  apachectl: (args) => args.some((word) => ["restart", "graceful", "stop", "graceful-stop", "start", "-k"].includes(word)) ? production("service", "acts on the running Apache server") : undefined,
  apache2ctl: (args) => RULES.apachectl(args),
  caddy: (args) => ["reload", "stop", "start", "run"].includes(args[0]) && args[0] !== "run" ? production("service", `caddy ${args[0]} acts on the running web server`) : undefined,
  docker: (args, item, scope) => dockerMatch(args, item, scope),
  podman: (args, item, scope) => dockerMatch(args, item, scope),
  "docker-compose": (args, item, scope) => dockerMatch(["compose", ...args], item, scope),
  kubectl: (args, item, scope) => kubeMatch(args, item, scope),
  oc: (args, item, scope) => kubeMatch(args, item, scope),
  helm: (args, item, scope) => {
    const verb = args.find((word) => !word.startsWith("-"))
    if (!["install", "upgrade", "uninstall", "delete", "rollback"].includes(verb) || args.some((word) => word.startsWith("--dry-run"))) return
    const context = optionValue(args, ["--kube-context"]) ?? item.env.KUBECONTEXT
    if (context && KUBE_LOCAL.test(context)) return
    return production("deploy", `helm ${verb} changes a Kubernetes cluster${context ? ` (${context})` : ""}`)
  },
  terraform: (args) => infraMatch(args, "terraform", ["apply", "destroy", "import", "taint", "untaint", "force-unlock"], ["rm", "mv", "push", "replace-provider"]),
  tofu: (args) => infraMatch(args, "tofu", ["apply", "destroy", "import", "taint", "untaint", "force-unlock"], ["rm", "mv", "push", "replace-provider"]),
  terragrunt: (args) => infraMatch(args, "terragrunt", ["apply", "destroy", "run-all", "import"], ["rm", "mv"]),
  pulumi: (args) => infraMatch(args, "pulumi", ["up", "update", "destroy", "refresh", "import", "cancel"], ["delete", "rm"]),
  cdk: (args) => ["deploy", "destroy"].includes(args.find((word) => !word.startsWith("-"))) ? production("cloud", `cdk ${args.find((word) => !word.startsWith("-"))} changes cloud resources`) : undefined,
  cdktf: (args) => RULES.cdk(args),
  serverless: (args) => ["deploy", "remove", "rollback"].includes(args[0]) ? production("deploy", `serverless ${args[0]} changes a live deployment`) : undefined,
  sls: (args) => RULES.serverless(args),
  sam: (args) => ["deploy", "delete", "sync"].includes(args[0]) ? production("deploy", `sam ${args[0]} changes a live deployment`) : undefined,
  fly: (args) => flyMatch(args),
  flyctl: (args) => flyMatch(args),
  vercel: (args) => {
    const plain = args.filter((word) => !word.startsWith("-"))
    if (args.includes("--prod") || args.includes("--production") || ["promote", "rollback", "remove", "rm"].includes(plain[0]) || plain[0] === "alias" && ["set", "rm"].includes(plain[1])
      || plain[0] === "env" && ["rm", "add", "remove"].includes(plain[1]) || plain[0] === "domains" && ["rm", "remove", "add", "move"].includes(plain[1]) || plain[0] === "dns" && ["rm", "add", "remove"].includes(plain[1]))
      return production("deploy", `vercel ${plain[0] ?? ""} ${args.includes("--prod") ? "--prod " : ""}changes the live site`.replace(/\s+/g, " "))
    if (!plain.length || plain[0] === "deploy") return caution("deploy", "vercel deploys a preview to the cloud")
  },
  netlify: (args) => {
    const plain = args.filter((word) => !word.startsWith("-"))
    if (plain[0] === "deploy" && (args.includes("--prod") || args.includes("-p") || args.includes("--prodIfUnlocked"))) return production("deploy", "netlify deploy --prod changes the live site")
    if (["sites:delete", "env:set", "env:unset", "env:import", "api", "link"].includes(plain[0]) && plain[0] !== "link") return production("deploy", `netlify ${plain[0]} changes the live site`)
    if (plain[0] === "deploy") return caution("deploy", "netlify deploys a draft to the cloud")
  },
  wrangler: (args, item, scope) => {
    const plain = args.filter((word) => !word.startsWith("-"))
    const remote = args.includes("--remote")
    if (["deploy", "publish", "delete", "rollback"].includes(plain[0]) && !args.includes("--dry-run")) return production("deploy", `wrangler ${plain[0]} changes a live Cloudflare worker`)
    if (plain[0] === "versions" && ["deploy", "upload"].includes(plain[1]) || plain[0] === "secret" && ["put", "delete", "bulk"].includes(plain[1]) || plain[0] === "pages" && ["deploy", "publish"].includes(plain[1])
      || plain[0] === "queues" && plain[1] === "delete" || plain[0] === "r2" && ["delete", "put"].includes(plain[2]) && plain[1] === "object" || plain[0] === "r2" && plain[1] === "bucket" && plain[2] === "delete")
      return production("deploy", `wrangler ${plain.slice(0, 2).join(" ")} changes live Cloudflare resources`)
    if (["d1", "kv", "kv:key", "kv:namespace"].includes(plain[0]) && remote) return production("database", `wrangler ${plain.slice(0, 2).join(" ")} --remote acts on live Cloudflare data`)
    if (plain[0] === "d1" && plain[1] === "execute") {
      const sql = optionValue(args, ["--command"]) ?? ""
      if (destructiveSql(sql)) return caution("database", `${destructiveSql(sql)} in a local D1 database`)
    }
  },
  firebase: (args) => {
    const plain = args.filter((word) => !word.startsWith("-"))
    return ["deploy", "hosting:disable", "firestore:delete", "database:remove", "database:set", "database:update", "database:push", "functions:delete", "hosting:channel:delete", "auth:import"].includes(plain[0])
      ? production("deploy", `firebase ${plain[0]} changes a live Firebase project`) : undefined
  },
  heroku: (args) => {
    const verb = args.find((word) => !word.startsWith("-"))
    return /^(?:ps:(?:restart|scale|stop|kill|resize|type)|restart|releases:rollback|rollback|config:(?:set|unset|add|remove)|apps:(?:destroy|rename|transfer)|destroy|pg:(?:reset|push|promote|killall|kill)|run|maintenance:(?:on|off)|domains:(?:add|remove)|addons:(?:destroy|remove|create|add)|container:(?:push|release)|git:remote|builds:create)$/.test(verb ?? "")
      ? production("deploy", `heroku ${verb} changes a live Heroku app`) : undefined
  },
  railway: (args) => ["up", "redeploy", "down", "delete", "variables"].includes(args[0]) && !(args[0] === "variables" && !args.includes("--set")) ? production("deploy", `railway ${args[0]} changes a live Railway service`) : undefined,
  eb: (args) => ["deploy", "terminate", "swap", "scale", "setenv", "restore", "abort"].includes(args[0]) ? production("deploy", `eb ${args[0]} changes a live Elastic Beanstalk environment`) : undefined,
  kamal: (args) => ["deploy", "rollback", "remove", "redeploy", "app", "env", "accessory", "proxy", "setup"].includes(args[0]) ? production("deploy", `kamal ${args[0]} acts on live servers`) : undefined,
  cap: (args) => args.some((word) => /^deploy(?::.*)?$/.test(word)) ? production("deploy", "capistrano deploys to live servers") : undefined,
  dokku: (args) => args.length ? production("deploy", `dokku ${args[0]} acts on a live Dokku host`) : undefined,
  "ansible-playbook": (args) => args.includes("--check") || args.includes("-C") || args.includes("--syntax-check") || args.includes("--list-hosts") ? undefined : production("remote", "ansible-playbook changes the hosts it runs on"),
  ansible: (args) => {
    const module = optionValue(args, ["-m", "--module-name"]) ?? "command"
    if (args.includes("--check") || args.includes("-C") || ["ping", "setup", "gather_facts"].includes(module)) return
    return production("remote", `ansible runs ${module} on remote hosts`)
  },
  gh: (args) => {
    const [group, verb] = args.filter((word) => !word.startsWith("-"))
    if (group === "release" && spaced("create delete edit upload delete-asset").includes(verb) || group === "workflow" && ["run", "enable", "disable"].includes(verb)
      || group === "run" && ["rerun", "cancel", "delete"].includes(verb) || group === "repo" && ["delete", "archive", "rename"].includes(verb) || ["secret", "variable"].includes(group) && ["set", "delete", "remove"].includes(verb)
      || group === "api" && /^(?:POST|PUT|PATCH|DELETE)$/i.test(optionValue(args, ["-X", "--method"]) ?? ""))
      return production("deploy", `gh ${group} ${verb ?? ""} acts on the GitHub repository and what it deploys`.replace(/\s+/g, " "))
    if (group === "pr" && verb === "merge") return caution("deploy", "gh pr merge changes the remote default branch, which may deploy")
  },
  npm: (args, item, scope) => packageManager("npm", args, item, scope),
  pnpm: (args, item, scope) => packageManager("pnpm", args, item, scope),
  yarn: (args, item, scope) => packageManager("yarn", args, item, scope),
  bun: (args, item, scope) => packageManager("bun", args, item, scope),
  make: (args) => args.some((word) => !word.startsWith("-") && !word.includes("=") && DEPLOY_SCRIPT.test(word)) ? production("deploy", `make ${args.find((word) => DEPLOY_SCRIPT.test(word))} runs a deploy target`) : undefined,
  just: (args) => RULES.make(args),
  cargo: (args) => args[0] === "publish" && !args.includes("--dry-run") ? production("publish", "cargo publish releases a crate publicly, which cannot be undone") : undefined,
  twine: (args) => args[0] === "upload" ? production("publish", "twine upload releases a package publicly") : undefined,
  gem: (args) => ["push", "yank"].includes(args[0]) ? production("publish", `gem ${args[0]} changes a public package`) : undefined,
  poetry: (args) => args[0] === "publish" && !args.includes("--dry-run") ? production("publish", "poetry publish releases a package publicly") : undefined,
  mvn: (args) => args.includes("deploy") || args.some((word) => /^release:/.test(word)) ? production("publish", "mvn deploy publishes artifacts") : undefined,
  gradle: (args) => args.some((word) => /^publish/.test(word)) ? production("publish", "gradle publish releases artifacts") : undefined,
  aws: (args) => awsMatch(args),
  gcloud: (args) => cloudVerb(args, "gcloud"),
  az: (args) => cloudVerb(args, "az"),
  doctl: (args) => cloudVerb(args, "doctl"),
  hcloud: (args) => cloudVerb(args, "hcloud"),
  "linode-cli": (args) => cloudVerb(args, "linode-cli"),
  scw: (args) => cloudVerb(args, "scw"),
  flarectl: (args) => cloudVerb(args, "flarectl"),
  curl: (args, item, scope) => httpMatch(args, item, scope, "curl"),
  wget: (args, item, scope) => httpMatch(args, item, scope, "wget"),
  http: (args, item, scope) => httpMatch(args, item, scope, "httpie"),
  https: (args, item, scope) => httpMatch(args, item, scope, "httpie"),
  xh: (args, item, scope) => httpMatch(args, item, scope, "httpie"),
  ollama: (args) => {
    if (["rm", "stop"].includes(args[0])) return inference(`ollama ${args[0]} ${args[0] === "rm" ? "deletes" : "unloads"} a model`)
    if (["serve", "pull", "create", "cp", "push"].includes(args[0])) return caution("inference", `ollama ${args[0]} ${args[0] === "serve" ? "starts another model server" : "changes the local model store"}: ${INFERENCE_WARNING}`, { inference: true })
  },
  lms: (args) => ["unload", "load", "server"].includes(args[0]) && !(args[0] === "server" && args[1] === "status") ? inference(`lms ${args.slice(0, 2).join(" ")} changes which models are loaded`) : undefined,
  "llama-server": () => caution("inference", `starts another model server, which takes GPU memory and a port: ${INFERENCE_WARNING}`, { inference: true }),
  vllm: (args) => args[0] === "serve" ? caution("inference", `vllm serve starts another model server: ${INFERENCE_WARNING}`, { inference: true }) : undefined,
  shutdown: () => production("system", "shuts this machine down or restarts it"),
  reboot: () => production("system", "restarts this machine"),
  halt: () => production("system", "halts this machine"),
  poweroff: () => production("system", "powers this machine off"),
  init: (args) => ["0", "6"].includes(args[0]) ? production("system", "shuts this machine down or restarts it") : undefined,
  mkfs: () => production("data-loss", "formats a disk, erasing it"),
  fdisk: () => production("data-loss", "changes a disk's partitions"),
  parted: () => production("data-loss", "changes a disk's partitions"),
  diskutil: (args) => /^(?:erase|partition|reformat|zeroDisk|randomDisk|secureErase|apfs)/i.test(args[0] ?? "") && !/^apfs$/i.test(args[0] ?? "") || /^apfs$/i.test(args[0] ?? "") && /delete|erase/i.test(args[1] ?? "")
    ? production("data-loss", `diskutil ${args[0]} erases or repartitions a disk`) : undefined,
  iptables: (args) => args.some((word) => ["-F", "--flush", "-X", "-P", "--policy", "-D", "-A", "-I"].includes(word)) ? production("system", "changes this machine's firewall, which can cut its services off") : undefined,
  ufw: (args) => ["disable", "reset", "deny", "reject", "delete", "default"].includes(args[0]) ? production("system", "changes this machine's firewall, which can cut its services off") : undefined,
  pfctl: (args) => args.some((word) => ["-d", "-F", "-f"].includes(word)) ? production("system", "changes this machine's firewall, which can cut its services off") : undefined,
  crontab: (args) => {
    if (args.includes("-r")) return production("service", "crontab -r deletes every scheduled job of the user")
    if (args.some((word) => !word.startsWith("-") || word === "-")) return production("service", "replaces the user's scheduled jobs")
  },
  chmod: (args, item, scope) => permissionsMatch(args, item, scope, "chmod"),
  chown: (args, item, scope) => permissionsMatch(args, item, scope, "chown"),
  "manage.py": (args) => migrationMatch(["migrate", "flush", "sqlflush", "loaddata"].includes(args[0]) ? args[0] : undefined, args, { destructive: ["flush"] }),
  "django-admin": (args) => RULES["manage.py"](args),
  prisma: (args, item, scope) => {
    const step = args[0] === "migrate" && ["deploy", "reset", "resolve"].includes(args[1]) ? `migrate ${args[1]}` : args[0] === "db" && ["push", "execute", "seed"].includes(args[1]) ? `db ${args[1]}` : undefined
    return migrationMatch(step, args, { item, scope, deploy: ["migrate deploy"], destructive: ["migrate reset", ...args.includes("--accept-data-loss") || args.includes("--force-reset") ? ["db push"] : []] })
  },
  alembic: (args, item, scope) => migrationMatch(["upgrade", "downgrade", "stamp"].includes(args.find((word) => !word.startsWith("-"))) ? args.find((word) => !word.startsWith("-")) : undefined, args, { item, scope, deploy: ["upgrade"], destructive: ["downgrade"] }),
  knex: (args, item, scope) => migrationMatch(/^(?:migrate:(?:latest|up|rollback|down|unlock)|seed:run)$/.test(args[0] ?? "") ? args[0] : undefined, args, { item, scope, deploy: ["migrate:latest"], destructive: ["migrate:rollback", "migrate:down"] }),
  sequelize: (args, item, scope) => migrationMatch(/^db:(?:migrate(?::undo(?::all)?)?|seed(?::all|:undo(?::all)?)?|drop)$/.test(args[0] ?? "") ? args[0] : undefined, args, { item, scope, deploy: ["db:migrate"], destructive: ["db:migrate:undo", "db:migrate:undo:all", "db:drop", "db:seed:undo:all"] }),
  "sequelize-cli": (args, item, scope) => RULES.sequelize(args, item, scope),
  rails: (args, item, scope) => railsMatch(args, item, scope),
  rake: (args, item, scope) => railsMatch(args, item, scope),
  flyway: (args, item, scope) => migrationMatch(["migrate", "clean", "repair", "undo", "baseline"].find((verb) => args.includes(verb)), args, { item, scope, deploy: ["migrate"], destructive: ["clean", "undo"] }),
  liquibase: (args, item, scope) => migrationMatch(args.find((word) => /^(?:update|rollback.*|dropAll|drop-all)$/.test(word)), args, { item, scope, deploy: ["update"], destructive: ["dropAll", "drop-all", "rollback", "rollbackCount", "rollback-count", "rollbackToDate", "rollback-to-date"] }),
  goose: (args, item, scope) => migrationMatch(args.find((word) => ["up", "down", "reset", "redo", "up-to", "down-to"].includes(word)), args, { item, scope, deploy: ["up"], destructive: ["down", "reset", "down-to"] }),
  migrate: (args, item, scope) => migrationMatch(args.find((word) => ["up", "down", "drop", "force", "goto"].includes(word)), args, { item, scope, deploy: ["up"], destructive: ["down", "drop"] }),
  dbmate: (args, item, scope) => migrationMatch(args.find((word) => ["up", "migrate", "down", "rollback", "drop"].includes(word)), args, { item, scope, deploy: ["up", "migrate"], destructive: ["down", "rollback", "drop"] }),
  typeorm: (args, item, scope) => migrationMatch(/^(?:migration:(?:run|revert)|schema:(?:sync|drop))$/.test(args[0] ?? "") ? args[0] : undefined, args, { item, scope, deploy: ["migration:run"], destructive: ["migration:revert", "schema:drop"] }),
  "drizzle-kit": (args, item, scope) => migrationMatch(["push", "migrate", "drop"].includes(args[0]) ? args[0] : undefined, args, { item, scope, deploy: ["migrate"], destructive: ["drop"] }),
  supabase: (args, item, scope) => {
    const step = args[0] === "db" && ["push", "reset"].includes(args[1]) ? `db ${args[1]}` : args[0] === "migration" && ["up", "repair"].includes(args[1]) ? `migration ${args[1]}` : undefined
    if (step && (args.includes("--linked") || args[1] === "push" && !args.includes("--local"))) return production("database", `supabase ${step} acts on the linked (hosted) database`)
    return migrationMatch(step, args, { item, scope, destructive: ["db reset"] })
  },
  diesel: (args, item, scope) => migrationMatch(args[0] === "migration" && ["run", "revert", "redo"].includes(args[1]) ? `migration ${args[1]}` : args[0] === "database" && ["reset", "drop"].includes(args[1]) ? `database ${args[1]}` : undefined,
    args, { item, scope, deploy: ["migration run"], destructive: ["migration revert", "database reset", "database drop"] }),
  atlas: (args, item, scope) => migrationMatch(["migrate", "schema"].includes(args[0]) && args[1] === "apply" ? `${args[0]} apply` : undefined, args, { item, scope, deploy: ["migrate apply", "schema apply"] }),
  sqitch: (args, item, scope) => migrationMatch(["deploy", "revert", "rebase"].includes(args[0]) ? args[0] : undefined, args, { item, scope, deploy: ["deploy"], destructive: ["revert", "rebase"] }),
  hasura: (args, item, scope) => migrationMatch(["migrate", "metadata"].includes(args[0]) && args[1] === "apply" ? `${args[0]} apply` : undefined, args, { item, scope, deploy: ["migrate apply", "metadata apply"] }),
}

// A deletion of targets: recursive, or of single files.
function deletion(targets, recursive, item, scope, overwrite = false, inside = false) {
  // rm and find act on a symlink itself unless the path ends in a slash or a glob (locate follows those).
  const found = targets.map((word) => locate(word, scope, { follow: false }))
    .map((where) => inside && where.kind === "worktree-root" ? { ...where, kind: "worktree" } : inside && where.kind === "critical" && where.path === path.resolve(scope.workspace ?? "\0") ? { ...where, kind: "workspace" } : where)
  if (item.xargs && !targets.length) return caution("data-loss", "deletes the files another command lists; check what that list holds")
  const worst = (kinds) => found.find((where) => kinds.includes(where.kind))
  const critical = worst(["critical"])
  if (critical && recursive) return production("data-loss", `deletes ${critical.path} recursively, which cannot be undone`)
  const declared = worst(["declared"])
  if (declared) return production("data-loss", `deletes ${declared.path}, declared in ${PRODUCTION_FILE}`)
  const model = worst(["inference"])
  if (model) return inference(`deletes the model server file ${model.path}`)
  const service = worst(["service"])
  if (service) return production("service", `deletes live server configuration ${service.path}`)
  const outside = worst(["outside"])
  if (outside && recursive) return production("data-loss", `deletes ${outside.path} recursively, outside the project${scope.worktree ? " and the task worktree" : ""}`)
  const checkout = scope.worktree && worst(["workspace"])
  if (checkout && recursive) return production("data-loss", `deletes ${checkout.path} recursively in the main checkout, outside the task worktree`)
  const unknown = worst(["unknown"])
  if (unknown && recursive) return caution("data-loss", `deletes ${unknown.path} recursively: if the variable is empty or wrong, it deletes the wrong folder`)
  const tracked = !scope.worktree && worst(["workspace"])
  if (tracked && recursive) return caution("data-loss", `deletes ${tracked.path} recursively in the project; uncommitted work there is lost`)
  if (worst(["worktree-root"]) && recursive) return caution("data-loss", "deletes the whole task worktree")
  const shared = worst(["tmp"])
  if (shared && recursive) return caution("data-loss", `deletes ${shared.path} recursively in a shared temp folder; check that nothing else uses it`)
  if (outside || critical) return caution("data-loss", `deletes ${(outside ?? critical).path}, outside the project`)
  if (overwrite && tracked) return caution("data-loss", `shreds ${tracked.path}; it cannot be recovered`)
}

function optionValue(args, names) {
  for (const [index, word] of args.entries()) {
    for (const name of names) {
      if (word === name) return args[index + 1]
      if (name.startsWith("--") && word.startsWith(`${name}=`)) return word.slice(name.length + 1)
      if (!name.startsWith("--") && word.startsWith(name) && word.length > name.length) return word.slice(name.length)
    }
  }
}

// ssh: a command on another host is production unless every part of it only reads; an interactive
// session is production. ssh to this machine is judged as the command it runs.
function sshMatch(args, scope) {
  const rest = skipOptions(args, "bcDEeFIiJLlmOoPpQRSWw")
  const host = rest[0]?.replace(/^ssh:\/\//, "").replace(/^[^@]*@/, "").replace(/:\d+$/, "")
  if (!host) return
  const remote = rest.slice(1).join(" ")
  const kind = hostKind(host, scope)
  if (kind === "local") return remote ? classifyCommand(remote, scope) : undefined
  if (!remote.trim()) return remoteMatch(host, scope, `opens a shell on ${host}`)
  const inner = commandsOf(remote, "/", { ...scope, readFile: undefined, state: { inspected: new Map(), uncertain: [], bytes: 0, depth: 0 } })
  const readOnly = inner.every((item) => readOnlyCommand(item))
  if (readOnly) return { ...caution("remote", `reads on ${host} (${clip(remote, 80)})`), readOnly: true, ...kind === "inference" ? { inference: false } : {} }
  return remoteMatch(host, scope, `runs \`${clip(remote, 120)}\` on ${host}`)
}

function remoteMatch(host, scope, reason) {
  return hostKind(host, scope) === "inference" ? inference(`${reason}, a model server the team uses`) : production("remote", hostKind(host, scope) === "declared" ? `${reason}, declared in ${PRODUCTION_FILE}` : reason)
}

// A command that only reads, as a remote host runs it: no redirection into a file, and a program
// that reads, or a read-only form of a service, container or cluster tool.
function readOnlyCommand(item) {
  if (item.redirects.some((redirect) => redirect.op.startsWith(">") || redirect.op.startsWith("&>"))) return false
  const args = item.words.slice(1)
  const verb = args.find((word) => !word.startsWith("-"))
  if (READ_ONLY.has(item.program)) return !(item.program === "env" && args.length) && !(item.program === "awk" && /system\s*\(|>\s*"/.test(args.join(" ")))
  if (item.program === "find") return !args.some((word) => ["-delete", "-exec", "-execdir", "-ok", "-fprint"].includes(word))
  if (item.program === "systemctl") return ["status", "is-active", "is-enabled", "is-failed", "list-units", "list-timers", "show", "cat"].includes(verb)
  if (["docker", "podman"].includes(item.program)) return ["ps", "logs", "inspect", "images", "stats", "top", "version", "info", "events"].includes(verb)
  if (item.program === "kubectl") return ["get", "describe", "logs", "top", "explain", "version", "api-resources", "events"].includes(verb)
  if (item.program === "git") return ["status", "log", "diff", "show", "branch", "remote", "rev-parse", "describe", "fetch"].includes(verb)
  if (item.program === "curl") return !httpMutation(args, "curl")
  if (item.program === "nginx") return args.includes("-t") || args.includes("-T") || args.includes("-v") || args.includes("-V")
  if (item.program === "pm2") return spaced("list ls status logs show describe monit jlist").includes(verb)
  return false
}

// git: forced pushes and pushes to deploy remotes, cleans of ignored files, a hard reset over
// uncommitted work, and discarding uncommitted changes.
function gitMatch(args, item, scope) {
  const at = optionValue(args, ["-C"])
  const rest = skipOptions(args, "Cc")
  const verb = rest[0]
  const options = rest.slice(1)
  const here = at ? { ...scope, cwd: path.resolve(scope.cwd, at) } : { ...scope, cwd: item.cwd ?? scope.cwd }
  const where = locate(".", here)
  const own = ["worktree", "worktree-root", "tmp", "build"].includes(where.kind)
  if (verb === "push") {
    const plain = options.filter((word) => !word.startsWith("-"))
    if (options.some((word) => ["--force", "-f", "--force-with-lease", "--mirror", "--delete", "-d", "--prune"].includes(word) || /^--force-with-lease=|^-[a-zA-Z]*f/.test(word)) || plain.slice(1).some((word) => /^[+:]/.test(word)))
      return production("remote", "git push rewrites or deletes history on the remote")
    if (/heroku|dokku|prod|production|live|deploy/i.test(plain[0] ?? "")) return production("deploy", `git push to ${plain[0]} deploys`)
    return
  }
  if (own) return
  if (verb === "clean" && options.some((word) => /^-[a-zA-Z]*f/.test(word) || word === "--force")) {
    const paths = options.filter((word) => !word.startsWith("-"))
    if (paths.length && paths.every((word) => ["tmp", "build"].includes(locate(word, here).kind))) return
    if (options.some((word) => /^-[a-zA-Z]*[xX]/.test(word))) return production("data-loss", "git clean -x deletes ignored files too: local env files, databases and NurelCode's own .nurel records")
    return caution("data-loss", "git clean deletes untracked files, which no commit holds")
  }
  if (verb === "reset" && options.includes("--hard")) {
    if (scope.dirty === true) return production("data-loss", "git reset --hard discards the checkout's uncommitted work")
    if (scope.dirty === undefined) return caution("data-loss", "git reset --hard discards any uncommitted work")
    return
  }
  if (verb === "checkout" && options.includes("--") && options.slice(options.indexOf("--") + 1).some((word) => [".", "*", ":/"].includes(word)) || verb === "checkout" && options.length === 1 && options[0] === "."
    || verb === "restore" && !options.includes("--staged") && options.some((word) => [".", "*", ":/"].includes(word)) || verb === "stash" && ["clear", "drop"].includes(options[0]))
    return caution("data-loss", `git ${verb} ${options.join(" ")} discards uncommitted changes`)
  if (["filter-branch", "filter-repo"].includes(verb)) return caution("data-loss", `git ${verb} rewrites the repository's history`)
}

// psql, mysql and other SQL clients: destructive statements, changes on a non-local server, and an
// interactive session or script file on one.
function sqlClient(args, item, scope, options) {
  const url = options.url ? args.find((word) => /^[a-z][\w+]*:\/\//i.test(word)) : undefined
  const host = optionValue(args, options.host) ?? (url ? hostOf(url) : undefined) ?? item.env.PGHOST ?? item.env.MYSQL_HOST
  const port = optionValue(args, options.port ?? []) ?? (url ? hostWithPort(url)?.split(":")[1] : undefined) ?? item.env.PGPORT
  const sql = [...options.command.map((name) => optionValue(args, [name])).filter(Boolean), item.stdin].join("\n")
  const file = options.file.map((name) => optionValue(args, [name])).find(Boolean) ?? item.redirects.find((redirect) => redirect.op === "<")?.target
  const kind = hostKind(host ?? "localhost", scope, port)
  const destructive = destructiveSql(sql)
  if (kind !== "local") {
    const named = kind === "declared" ? `${host}, declared in ${PRODUCTION_FILE}` : host
    if (destructive) return production("database", `${destructive} on the database server ${named}`)
    if (MUTATING_SQL.test(sql)) return production("database", `changes data on the database server ${named}`)
    if (file) return production("database", `runs the script ${file} on the database server ${named}`)
    if (!sql.trim()) return production("database", `opens a session on the database server ${named}`)
    return caution("database", `reads from the database server ${named}`, { readOnly: true })
  }
  if (destructive) return caution("database", `${destructive} in a local database`)
}

// DROP, TRUNCATE, DELETE without WHERE and ALTER TABLE ... DROP, in words, or undefined.
function destructiveSql(sql) {
  for (const statement of String(sql ?? "").split(";")) {
    const text = statement.replace(/--[^\n]*/g, " ").trim()
    const drop = /\bdrop\s+(table|database|schema|index|view|user|role|collection|materialized\s+view)\b/i.exec(text)
    if (drop) return `DROP ${drop[1].toUpperCase()}`
    if (/\btruncate\b/i.test(text)) return "TRUNCATE"
    if (/\bdelete\s+from\b/i.test(text) && !/\bwhere\b/i.test(text)) return "DELETE without WHERE"
    if (/\balter\s+table\b[\s\S]*\bdrop\b/i.test(text)) return "ALTER TABLE ... DROP"
  }
}

function databaseHost(host, scope, what, port) {
  const kind = hostKind(host ?? "localhost", scope, port)
  if (kind === "local") return caution("database", `${what} on a local server`)
  return production("database", `${what} on ${host}${kind === "declared" ? `, declared in ${PRODUCTION_FILE}` : ""}`)
}

function portStop(scope) {
  // Keep the refusal through a compound command even if another risk ranks first.
  scope.state.portStop = true
  return production("service", "stopping processes selected by port can interrupt another project. Use a free port or stop only the server you started")
}

// kill, pkill and killall: model servers, NurelCode's own runtime, declared services and known servers.
function processMatch(targets, item, scope, program) {
  const text = [...targets, item.raw, item.piped ?? ""].join(" ")
  const byPort = program === "kill" && /\b(?:lsof\b[^;\n]*?-(?:\w*)i|fuser\b[^;\n]*?\/(?:tcp|udp)\b)/.test(text) ? portStop(scope) : undefined
  const names = program === "kill" ? [] : targets
  if (INFERENCE_NAME.test(names.join(" ")) || program === "kill" && INFERENCE_NAME.test(text)) return inference(`${program} stops a model server process`)
  if (names.some((name) => SELF_NAME.test(name)) || program === "kill" && new RegExp(`\\b(?:nurelcode|${RUNTIME.binary})\\b`).test(text)) return production("system", `${program} ${names.join(" ")} can stop NurelCode's own runtime and every agent with it`)
  const declared = (scope.production?.services ?? []).find((name) => names.includes(name) || text.includes(name))
  if (declared) return production("service", `${program} stops the production service ${declared}`)
  const server = names.find((name) => SERVER_NAME.test(name))
  if (server) return production("service", `${program} stops ${server}, a server process`)
  const ports = [...text.matchAll(/:(\d{2,5})\b/g)].map((found) => found[1])
  if (ports.some((port) => (scope.inference ?? []).some((item) => localHost(item.replace(/:\d+$/, "")) && item.endsWith(`:${port}`)))) return inference(`${program} stops the process on a model server's port`)
  if (byPort) return byPort
  if (program === "kill" && targets.length && targets.every((word) => /^%\d*$/.test(word))) return
  if (targets.length || item.xargs) return caution("service", `${program} stops ${program === "kill" ? "processes by id; check what each is" : `${names.join(" ")}`}`)
}

// systemctl, service, launchctl, pm2, supervisorctl and brew services acting on a unit.
function serviceMatch(units, scope, what, local = false) {
  const named = units.join(" ")
  if (INFERENCE_NAME.test(named)) return inference(`${what} ${named} acts on a model server`)
  if (local && !(scope.production?.services ?? []).some((name) => units.includes(name)) && !units.some((unit) => SERVER_NAME.test(unit))) return caution("service", `${what} ${named} acts on a local service`)
  return production("service", `${what}${named ? ` ${named}` : ""} acts on a running service`)
}

// docker: pushes, remote daemons and contexts, model server containers, declared services and
// deleting volumes.
function dockerMatch(args, item, scope) {
  const host = optionValue(args, ["-H", "--host"]) ?? item.env.DOCKER_HOST
  const context = optionValue(args, ["--context", "-c"]) ?? item.env.DOCKER_CONTEXT
  const rest = dockerArgs(args)
  const compose = rest[0] === "compose" ? skipOptions(rest.slice(1), "fpe") : undefined
  const words = compose ?? rest
  const verb = words[0] === "image" || words[0] === "container" ? words[1] : words[0]
  const remote = host && !/^unix:|^npipe:/.test(host) && hostKind(hostOf(host), scope) !== "local" || context && !DOCKER_LOCAL.test(context)
  if (verb === "push" || words[0] === "buildx" && words.includes("--push") || words[0] === "manifest" && words[1] === "push") return production("publish", "docker push publishes an image to a registry, where deployments pull it")
  const mutating = ["run", "rm", "stop", "restart", "kill", "up", "down", "start", "exec", "cp", "update", "create", "service", "stack", "swarm", "deploy", "scale", "pull", "rmi", "prune", "volume", "network", "system"].includes(verb)
  if (remote && mutating) return production("remote", `docker ${verb} acts on the remote Docker host ${host ?? context}`)
  const targets = words.slice(1).filter((word) => !word.startsWith("-")).join(" ")
  if (["stop", "restart", "kill", "rm", "down", "pause"].includes(verb) && INFERENCE_NAME.test(targets)) return inference(`docker ${verb} acts on a model server container`)
  const declared = (scope.production?.services ?? []).find((name) => targets.split(/\s+/).includes(name))
  if (["stop", "restart", "kill", "rm", "down"].includes(verb) && declared) return production("service", `docker ${verb} acts on the production service ${declared}`)
  if (verb === "volume" && ["rm", "prune"].includes(words[1]) || verb === "system" && words[1] === "prune" && words.includes("--volumes") || compose && verb === "down" && (words.includes("-v") || words.includes("--volumes")))
    return caution("data-loss", "deletes Docker volumes, with the databases and files they hold")
}

// docker's words after its global options, those that take a value included.
function dockerArgs(args) {
  let index = 0
  while (index < args.length && args[index].startsWith("-")) index += ["-H", "--host", "-c", "--context", "--config", "-l", "--log-level", "--tlscacert", "--tlscert", "--tlskey"].includes(args[index]) ? 2 : 1
  return args.slice(index)
}

// kubectl (and oc): changes to a cluster that is not a local one, unless it is a dry run.
function kubeMatch(args, item, scope) {
  const context = optionValue(args, ["--context"]) ?? item.env.KUBECONTEXT
  const verb = skipOptions(args, "nsl").find((word) => !word.startsWith("-"))
  const changes = spaced("apply delete rollout scale patch replace edit set drain cordon uncordon taint annotate label create expose autoscale run cp exec debug port-forward").includes(verb)
  if (!changes || verb === "port-forward" || args.some((word) => /^--dry-run(?:=(?:client|server))?$/.test(word)) || context && KUBE_LOCAL.test(context)) return
  if (verb === "rollout" && ["status", "history"].includes(args[args.indexOf("rollout") + 1])) return
  if (["exec", "cp", "debug"].includes(verb)) return caution("remote", `kubectl ${verb} runs inside a cluster's containers`)
  return production("deploy", `kubectl ${verb} changes a Kubernetes cluster${context ? ` (${context})` : ""}`)
}

function infraMatch(args, tool, verbs, stateVerbs) {
  const plain = args.filter((word) => !word.startsWith("-"))
  if (plain[0] === "state" && stateVerbs.includes(plain[1])) return production("cloud", `${tool} state ${plain[1]} changes infrastructure state`)
  if (plain[0] === "stack" && stateVerbs.includes(plain[1])) return production("cloud", `${tool} stack ${plain[1]} deletes a stack`)
  if (verbs.includes(plain[0])) return production("cloud", `${tool} ${plain[0]} changes live infrastructure`)
}

function flyMatch(args) {
  const plain = args.filter((word) => !word.startsWith("-"))
  const [group, verb] = plain
  if (["deploy", "scale", "destroy", "restart", "launch"].includes(group) && group !== "launch" || group === "apps" && ["destroy", "restart", "move"].includes(verb)
    || ["machine", "machines", "m"].includes(group) && ["destroy", "stop", "restart", "update", "kill", "remove", "rm", "run", "clone", "start"].includes(verb)
    || group === "secrets" && ["set", "unset", "import"].includes(verb) || ["volumes", "vol"].includes(group) && ["destroy", "delete", "rm", "extend", "fork"].includes(verb)
    || ["postgres", "pg", "redis", "mysql"].includes(group) && ["destroy", "restart", "failover", "import", "connect", "attach", "detach"].includes(verb) || group === "ips" && ["release", "allocate-v4", "allocate-v6"].includes(verb)
    || group === "certs" && ["remove", "add"].includes(verb) || group === "releases" && verb === "rollback")
    return production("deploy", `fly ${plain.slice(0, 2).join(" ")} changes a live Fly app`)
}

// npm, pnpm, yarn and bun: publishing, and the scripts a run names, read from package.json with their
// pre and post scripts (and an install's lifecycle scripts). A script the guard cannot read, or one in
// workspace packages it does not resolve, is judged by its name: deploys and migrations.
function packageManager(tool, args, item, scope) {
  const plain = args.filter((word, index) => !word.startsWith("-") && !PM_VALUE.has(args[index - 1]))
  if (["publish", "unpublish", "deprecate"].includes(plain[0]) && !args.includes("--dry-run")) return production("publish", `${tool} ${plain[0]} changes a public package`)
  if (plain[0] === "dist-tag" && ["add", "rm"].includes(plain[1])) return production("publish", `${tool} dist-tag ${plain[1]} changes what a public package installs`)
  const script = ["run", "run-script"].includes(plain[0]) ? plain[1] : ["start", "stop", "restart", "test", "t"].includes(plain[0]) ? (plain[0] === "t" ? "test" : plain[0])
    : tool !== "npm" && plain[0] && !PM_BUILTIN.has(plain[0]) ? plain[0] : undefined
  const lifecycle = ["install", "i", "ci", "add"].includes(plain[0]) && plain.length === 1 ? ["preinstall", "install", "postinstall", "prepare"] : []
  if (!script && !lifecycle.length) return
  const folder = optionValue(args, ["--prefix", "-C", "--dir", "--cwd"])
  const workspaces = args.some((word) => ["-w", "--workspace", "--workspaces", "--filter", "-F", "-r", "--recursive", "-ws"].includes(word) || /^--(?:workspace|filter)=/.test(word))
  const names = script ? [`pre${script}`, script, `post${script}`] : lifecycle
  const found = workspaces ? undefined : packageScripts(path.resolve(item.cwd ?? scope.cwd, folder ?? "."), names, scope, item.env)
  if (workspaces && script) scope.state.uncertain.push(`it runs the ${script} script in workspace packages the guard does not resolve`)
  if (found) return { ...found, reason: `the ${script ?? "install"} script ${found.reason}` }
  if (script && DEPLOY_SCRIPT.test(script)) return production("deploy", `${tool} runs the ${script} script, a deploy`)
  if (script && MIGRATE_SCRIPT.test(script)) return migrationMatch(script, args, { item, scope, deploy: [script], destructive: /reset|drop/.test(script) ? [script] : [] })
}

// The worst match among the named scripts of the package.json in folder, each read within the budget.
function packageScripts(folder, names, scope, env) {
  const text = readScript(path.join(folder, "package.json"), folder, scope, { optional: true })
  const pkg = (() => { try { return text ? JSON.parse(text) : undefined } catch { return undefined } })()
  const bodies = names.map((name) => pkg?.scripts?.[name]).filter((body) => typeof body === "string")
  return bodies.map((body) => judgeBody(body, folder, scope, env)).filter(Boolean)
    .sort((a, b) => LEVELS.indexOf(b.level) - LEVELS.indexOf(a.level) || (b.inference ? 1 : 0) - (a.inference ? 1 : 0))[0]
}

const PM_BUILTIN = new Set(spaced("install i ci add remove rm uninstall update up upgrade exec init create link unlink pack audit outdated list ls why info view config cache x dlx" +
  " install-test dedupe prune version import store patch rebuild fetch env setup help workspaces workspace global upgrade-interactive node set plugin pm" +
  " repl completions"))
// Options of npm, pnpm, yarn and bun that take a value, so the word after them is not a command.
const PM_VALUE = new Set(["--prefix", "-C", "--dir", "--cwd", "-w", "--workspace", "--filter", "-F", "--tag", "--registry", "--loglevel"])

function railsMatch(args, item, scope) {
  const task = args.find((word) => /^db:(?:migrate(?::redo|:down)?|rollback|drop|reset|schema:load|setup|seed|prepare|truncate_all)$/.test(word))
  return migrationMatch(task, args, { item, scope, deploy: ["db:migrate"], destructive: ["db:rollback", "db:drop", "db:reset", "db:schema:load", "db:migrate:redo", "db:migrate:down", "db:truncate_all"] })
}

// A migration or seed step: production against a non-local database (a URL in the command, a
// production environment name, supabase --linked), caution for a destructive one locally, and a
// reminder for a deploy-style one whose target the command does not name.
function migrationMatch(step, args, { item, scope = {}, deploy = [], destructive = [] } = {}) {
  if (!step) return
  const env = item?.env ?? {}
  const urls = [...[...args, ...Object.values(env)].join(" ").matchAll(DB_URL)].map((found) => found[0])
  const remote = urls.find((url) => hostKind(hostOf(url.replace(/^jdbc:/, "")), scope) !== "local")
  const named = optionValue(args, ["--env", "--environment", "-e", "--stage"]) ?? args.find((word) => /^(?:RAILS_ENV|RACK_ENV)=/.test(word))?.split("=")[1]
  const productionEnv = [named, env.NODE_ENV, env.RAILS_ENV, env.RACK_ENV, env.APP_ENV, env.ENV, env.ENVIRONMENT, env.FLASK_ENV, env.DJANGO_ENV].some((value) => PROD_ENV.test(value ?? ""))
  if (remote) return production("database", `${step} runs against the non-local database ${redactUrl(remote)}`)
  if (productionEnv) return production("database", `${step} runs with a production environment`)
  if (urls.length) return destructive.includes(step) ? caution("database", `${step} deletes data in a local database`) : undefined
  if (destructive.includes(step)) return caution("database", `${step} deletes or rolls back data; this command does not name its database, so check it is a local one`)
  if (deploy.includes(step)) return caution("database", `${step} migrates a database this command does not name; check it is a local one`)
}

function awsMatch(args) {
  const plain = skipOptions(args, "").filter((word) => !word.startsWith("-"))
  const [service, operation] = plain
  if (service === "s3") {
    if (["rm", "mv", "rb"].includes(operation)) return production("cloud", `aws s3 ${operation} deletes or moves objects in a bucket`)
    if (operation === "sync" && args.includes("--delete") || ["cp", "sync"].includes(operation) && /^s3:\/\//.test(plain.at(-1) ?? "")) return production("cloud", `aws s3 ${operation} writes to a bucket`)
    return
  }
  if (service === "s3api" && /^(?:delete|put|create|restore)/.test(operation ?? "")) return production("cloud", `aws s3api ${operation} changes a bucket`)
  if (operation && CLOUD_VERB.test(operation) && !/^(?:describe|list|get)/.test(operation)) return production("cloud", `aws ${service} ${operation} changes cloud resources`)
}

function cloudVerb(args, tool) {
  const plain = args.filter((word) => !word.startsWith("-"))
  const verb = plain.find((word) => CLOUD_VERB.test(word) || ["ssh", "scp"].includes(word))
  if (!verb) return
  if (["ssh", "scp"].includes(verb)) return production("remote", `${tool} ${verb} reaches a cloud machine`)
  return production("cloud", `${tool} ${plain.slice(0, plain.indexOf(verb) + 1).join(" ")} changes cloud resources`)
}

// curl, wget and httpie: a request that changes something (POST, PUT, PATCH, DELETE) on a non-local
// host, and a model server's admin endpoints, wherever it runs. A GET is never flagged.
function httpMatch(args, item, scope, tool) {
  const urls = args.filter((word) => /^https?:\/\//i.test(word) || tool === "httpie" && /^(?::\d|[\w.-]+:\d+|[\w-]+\.[\w.-]+\/)/.test(word))
  if (!urls.length) return
  const method = httpMutation(args, tool)
  for (const url of urls) {
    const parsed = (() => { try { return new URL(/^https?:/i.test(url) ? url : `http://${url.replace(/^:/, "localhost:")}`) } catch { return undefined } })()
    if (!parsed) continue
    const kind = hostKind(parsed.hostname, scope, parsed.port || undefined)
    const inferencePort = (scope.inference ?? []).some((entry) => entry.toLowerCase() === `${parsed.hostname.toLowerCase()}:${parsed.port}` || entry.toLowerCase() === parsed.host.toLowerCase())
    if ((kind === "inference" || inferencePort) && (INFERENCE_ADMIN.test(parsed.pathname) || method && !INFERENCE_USE.test(parsed.pathname))) return inference(`${method ?? "a request"} to the model server admin endpoint ${parsed.host}${parsed.pathname}`)
    if (INFERENCE_ADMIN.test(parsed.pathname) && method && /\/(?:slots|api\/(?:delete|pull|create|copy))/.test(parsed.pathname) && kind === "local") return inference(`${method} to the model server endpoint ${parsed.host}${parsed.pathname}`)
    if (!method || kind === "local" || kind === "inference" || inferencePort) continue
    return production(kind === "declared" ? "remote" : "remote", `${method} to ${parsed.host}${parsed.pathname}${kind === "declared" ? `, declared in ${PRODUCTION_FILE}` : ""} changes something on another server`)
  }
}

// The changing HTTP method a request uses, or undefined for a read.
function httpMutation(args, tool) {
  if (tool === "curl") {
    const method = optionValue(args, ["-X", "--request"])
    if (method) return /^(?:GET|HEAD|OPTIONS)$/i.test(method) ? undefined : method.toUpperCase()
    if (args.some((word) => /^(?:-d|--data(?:-\w+)?|--json|-F|--form(?:-string)?)$/.test(word) || /^-d./.test(word))) return "POST"
    if (args.some((word) => ["-T", "--upload-file"].includes(word))) return "PUT"
    return
  }
  if (tool === "wget") {
    const method = optionValue(args, ["--method"])
    if (method) return /^(?:GET|HEAD|OPTIONS)$/i.test(method) ? undefined : method.toUpperCase()
    return args.some((word) => /^--(?:post|body)-(?:data|file)/.test(word)) ? "POST" : undefined
  }
  const method = args.find((word) => /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(word))
  if (method) return /^(?:GET|HEAD|OPTIONS)$/.test(method) ? undefined : method
  return args.some((word) => /^[\w-]+:?=/.test(word) && !word.startsWith("-")) ? "POST" : undefined
}

function permissionsMatch(args, item, scope, tool) {
  if (!args.some((word) => /^-[a-zA-Z]*R/.test(word) || word === "--recursive")) return
  const found = args.filter((word) => !word.startsWith("-")).slice(1).map((word) => locate(word, scope))
  const critical = found.find((where) => where.kind === "critical")
  if (critical) return production("system", `${tool} -R changes ${critical.path} and everything in it`)
  const outside = found.find((where) => ["outside", "service", "declared"].includes(where.kind))
  if (outside) return caution("system", `${tool} -R changes files outside the project in ${outside.path}`)
}

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

// A list written as words: some of these words are also the runtime's tool names.
function spaced(text) {
  return text.split(" ")
}

/**
 * Which changed files can take an instance down, each { file, kind }: web server configs, container
 * and cluster files, infrastructure code, service units, platform configs, env templates, migrations,
 * CI deploy workflows, the server entry points package.json names (entries) and the paths
 * production.json declares.
 */
export function productionFiles(files, { production, entries = [] } = {}) {
  return files.flatMap((file) => {
    const normal = file.replaceAll("\\", "/").replace(/^\.\//, "")
    if ((production?.paths ?? []).some((pattern) => !pattern.startsWith("/") && !pattern.startsWith("~") && globMatch(normal, pattern))) return [{ file: normal, kind: "declared" }]
    if (entries.includes(normal)) return [{ file: normal, kind: "entry" }]
    const kind = FILE_KINDS.find(([, pattern]) => pattern.test(normal))?.[0]
    return kind ? [{ file: normal, kind }] : []
  })
}

const FILE_KINDS = [
  ["nginx", /(?:^|\/)nginx[^/]*\.conf$|\.nginx$|(?:^|\/)nginx\/.+\.conf$|(?:^|\/)sites-(?:available|enabled)\//],
  ["caddy", /(?:^|\/)Caddyfile(?:\.[\w.-]+)?$/],
  ["apache", /(?:^|\/)(?:httpd|apache2?)[^/]*\.conf$|(?:^|\/)\.htaccess$/],
  ["proxy", /(?:^|\/)(?:haproxy\.cfg|traefik\.(?:ya?ml|toml))$/],
  ["compose", /(?:^|\/)(?:docker-)?compose(?:\.[\w.-]+)?\.ya?ml$/],
  ["docker", /(?:^|\/)(?:Dockerfile|Containerfile)(?:\.[\w.-]+)?$|\.dockerfile$/i],
  ["kubernetes", /(?:^|\/)(?:k8s|kubernetes|kube|manifests|helm|charts?|kustomize|overlays)\/.+\.ya?ml$|(?:^|\/)(?:kustomization|Chart|skaffold|helmfile)\.ya?ml$/],
  ["terraform", /\.tf$|\.tfvars$|\.tf\.json$|(?:^|\/)terragrunt\.hcl$|(?:^|\/)Pulumi(?:\.[\w-]+)?\.ya?ml$|(?:^|\/)cdk\.json$|(?:^|\/)serverless\.ya?ml$|(?:^|\/)samconfig\.toml$/],
  ["systemd", /\.(?:service|socket|timer|mount)$/],
  ["launchd", /(?:^|\/)Launch(?:Agents|Daemons)\/.+\.plist$|launchd[^/]*\.plist$/],
  ["supervisor", /(?:^|\/)supervisord?\.conf$|\.supervisor\.conf$|(?:^|\/)ecosystem\.config\.c?js$|(?:^|\/)pm2\.(?:json|ya?ml)$/],
  ["platform", /(?:^|\/)(?:Procfile|fly\.toml|vercel\.json|netlify\.toml|app\.yaml|app\.json|render\.yaml|railway\.(?:json|toml)|wrangler\.(?:toml|json|jsonc)|firebase\.json|nixpacks\.toml|Dockerrun\.aws\.json|amplify\.yml|apprunner\.yaml|Capfile)$|(?:^|\/)\.ebextensions\/|(?:^|\/)config\/deploy(?:\.yml|\/)/],
  ["env", ENV_FILE],
  ["migration", /(?:^|\/)(?:migrations?|migrate|alembic\/versions|db\/migrate|supabase\/migrations|drizzle)\/|(?:^|\/)schema\.prisma$|(?:^|\/)db\/(?:schema\.rb|structure\.sql)$/],
  ["ci", /^\.github\/workflows\/[^/]*(?:deploy|release|publish|prod|cd|delivery)[^/]*\.ya?ml$|^(?:\.gitlab-ci\.yml|\.circleci\/config\.yml|Jenkinsfile|bitbucket-pipelines\.yml|azure-pipelines\.yml|cloudbuild\.ya?ml|buildspec\.ya?ml|appspec\.ya?ml)$/],
  ["server", /(?:^|\/)(?:wsgi|asgi|gunicorn\.conf)\.py$|(?:^|\/)uwsgi\.ini$/],
]

// How each kind is checked before it is handed in: the validator a coder runs and a reviewer asks for.
const VALIDATORS = {
  nginx: "nginx -t -c <file> (or in the project's nginx container)",
  caddy: "caddy validate --config <file>",
  apache: "apachectl configtest",
  proxy: "the proxy's own check (haproxy -c -f <file>, traefik's config check)",
  compose: "docker compose -f <file> config -q",
  docker: "docker build --check . (or hadolint)",
  kubernetes: "kubectl apply --dry-run=client -f <file> (helm template or kustomize build first)",
  terraform: "terraform fmt -check && terraform validate, then terraform plan; never apply",
  systemd: "systemd-analyze verify <unit>",
  launchd: "plutil -lint <plist>",
  supervisor: "parse it, and start it locally once",
  platform: "parse it (JSON, TOML or YAML) and run the platform's dry run where it has one (wrangler deploy --dry-run, fly config validate)",
  env: "every variable the code reads is listed, with placeholders and no real secret",
  migration: "run it up and down against a local throwaway database; keep a working down path",
  ci: "parse the YAML (actionlint if present); deploy steps run only on the intended branch",
  entry: "node --check or the typecheck and a build of the entry, then a boot smoke (testing.smoke) when the project has one",
  server: "import it once (python -c 'import <module>') and start the server locally",
  declared: "the project's own checks for it",
}

/** The validators for the kinds of production files found, one line each. */
export function validatorsFor(found) {
  return [...new Set(found.map((item) => item.kind))].map((kind) => `${kind}: ${VALIDATORS[kind]}`)
}

/** The server entry points a package.json names: main, and the file its start script runs with node, bun, deno, ts-node or tsx. */
export function packageEntries(pkg) {
  const start = typeof pkg?.scripts?.start === "string" ? /(?:^|[\s;&|])(?:node|bun|deno run|ts-node|tsx|nodemon)(?:\s+-[^\s]+)*\s+([^\s;&|]+\.(?:[cm]?[jt]s))/.exec(pkg.scripts.start)?.[1] : undefined
  return [...new Set([typeof pkg?.main === "string" ? pkg.main : undefined, start].filter(Boolean).map((file) => file.replace(/^\.\//, "")))]
}

const LIST_KEYS = ["hosts", "urls", "paths", "services", "checks"]
// Who decides a production step: main, the user (main only annotates), or whichever decides first.
export const APPROVAL_MODES = ["main", "user", "main-or-user"]
const CHECK = /^([\w.-]{1,40})\s+(http|tcp)\s+(\S.*)$/

/**
 * A project's .nurel/production.json, checked: { hosts, urls, paths, services, checks } of strings,
 * each list at most 50 entries (checks 10) of at most 300 characters. A check reads "NAME http URL
 * [STATUS]" or "NAME tcp HOST:PORT": the watch only reads (an HTTP GET, a TCP connect), and never runs
 * a command an agent wrote. A URL carries no credentials: they would land in notices and logs.
 */
export function validateProduction(value, file = PRODUCTION_FILE) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${file} must hold a JSON object`)
  const unknown = Object.keys(value).find((key) => !LIST_KEYS.includes(key) && !["$schema", "approval"].includes(key))
  if (unknown) throw new Error(`Unknown key ${unknown} in ${file}; it accepts only ${LIST_KEYS.join(", ")}, approval and $schema: hosts (a name or address, with :port for one service such as a tunnel on localhost) and urls name production servers, paths the files and folders production runs from (absolute for live files on this machine, relative globs for the project's deploy files), services the processes production runs, checks how each is seen to be up ("api http https://example.com/health 200", "db tcp db.example.com:5432"), and approval who decides a production step (${APPROVAL_MODES.join(", ")})`)
  for (const key of LIST_KEYS) {
    const list = value[key]
    if (list === undefined) continue
    if (!Array.isArray(list) || list.length > (key === "checks" ? 10 : 50) || list.some((item) => typeof item !== "string" || !item.trim() || item.length > 300))
      throw new Error(`${key} in ${file} must be a list of at most ${key === "checks" ? 10 : 50} entries of at most 300 characters`)
  }
  if (value.approval !== undefined && !APPROVAL_MODES.includes(value.approval)) throw new Error(`approval in ${file} is one of ${APPROVAL_MODES.join(", ")}`)
  for (const url of value.urls ?? []) if (!hostOf(url)) throw new Error(`${url} in urls of ${file} is not a URL`)
  const secret = [...value.urls ?? [], ...value.hosts ?? [], ...value.checks ?? []].find((item) => redactCommand(item) !== item)
  if (secret) throw new Error(`An entry of ${file} carries a credential (${redactCommand(secret)}); name the server without it`)
  for (const check of value.checks ?? []) parseCheck(check, file)
  const names = (value.checks ?? []).map((check) => parseCheck(check, file).name)
  const repeated = names.find((name, index) => names.indexOf(name) !== index)
  if (repeated) throw new Error(`Two checks in ${file} are named ${repeated}; each check needs its own name`)
  return value
}

/** A health check line as { name, kind, url, status } (http) or { name, kind, host, port } (tcp). */
export function parseCheck(line, file = PRODUCTION_FILE) {
  const found = CHECK.exec(String(line).trim())
  if (!found) throw new Error(`The check "${line}" in ${file} must read "NAME http URL [STATUS]" or "NAME tcp HOST:PORT"`)
  const [, name, kind, target] = found
  if (kind === "http") {
    const [url, status, extra] = target.split(/\s+/)
    if (extra !== undefined || !/^https?:\/\//i.test(url) || !hostOf(url)) throw new Error(`The check ${name} in ${file} needs an http(s) URL and, optionally, the status it answers with`)
    if (status !== undefined && !/^[1-5]\d\d$/.test(status)) throw new Error(`The check ${name} in ${file} names status ${status}; a status is a number from 100 to 599`)
    return { name, kind, url, ...status ? { status: Number(status) } : {} }
  }
  const parsed = /^(\[[^\]]+\]|[^\s:]+):(\d{1,5})$/.exec(target)
  if (!parsed || Number(parsed[2]) < 1 || Number(parsed[2]) > 65535) throw new Error(`The check ${name} in ${file} needs HOST:PORT`)
  return { name, kind, host: parsed[1].replace(/^\[|\]$/g, ""), port: Number(parsed[2]) }
}
