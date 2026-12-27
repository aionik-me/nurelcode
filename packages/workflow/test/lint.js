import { existsSync } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

// Defect patterns a sweep of the tree found, kept out (npm run typecheck runs this after the syntax
// check). Each problem names its rule, file and line; test/lint-allow.json lists the justified
// exceptions, each with its reason, and an exception that no longer matches anything fails the check
// too, so the list never outlives its code. The rules read the source as text with its comments,
// strings and regular expressions blanked (codeOnly), not as a parsed tree: they are tuned to this
// tree's own style.
export const RULES = {
  "spawn-error": "a spawn( whose child gets no \"error\" listener in the same function: a command that cannot start ends the process with an uncaught error, and anything waiting on its exit waits forever",
  "exec-limits": "an execFile( without both a timeout and a maxBuffer",
  "plugin-sync-spawn": "a synchronous spawn (spawnSync, execFileSync, execSync) in a plugin module or a module it imports: it blocks the runtime's event loop, and so every session's stream",
  "then-parse": ".then(<JSON.parse>, handler): the handler catches a failed read but not a corrupt or empty file; use .then(JSON.parse).catch(...)",
  "regexp-escape": "a new RegExp template that interpolates something other than a constant without escapeRegExp (src/escape-regexp.js)",
  "floating-promise": "a call of an async function whose promise nobody awaits, returns or catches (the sweep's floating2/floating3 shapes)",
  "ended-states": "a literal list of the five ended task states outside src/task-states.js: import ENDED",
  "dead-export": "an export nobody uses, not even its own module or a test",
}

const ENDED_STATES = ["merged", "cancelled", "timed-out", "rejected", "failed"]

/** Every problem in `sources` (relative path -> text; src/, bin/ and test/ files), [{ rule, file, line, text }]. */
export function lint(sources) {
  const files = [...sources.keys()].filter((file) => /^(?:src|bin)\//.test(file) && /\.(?:m?js|jsx)$/.test(file))
  const code = new Map(files.map((file) => [file, codeOnly(sources.get(file))]))
  const plugins = pluginModules(files, sources)
  const asyncNames = exportedAsync(files, sources)
  const words = wordCounts(sources)
  return files.flatMap((file) => {
    const text = sources.get(file)
    const masked = code.get(file)
    return [
      ...spawnErrors(text, masked), ...execLimits(text, masked), ...plugins.has(file) ? syncSpawns(text, masked) : [],
      ...thenParse(text, masked), ...regexpEscapes(text, masked), ...floatingPromises(text, asyncNames, masked),
      ...file === "src/task-states.js" ? [] : endedStates(text, masked), ...deadExports(text, words),
    ].map((problem) => ({ ...problem, file, line: lineOf(text, problem.at), text: text.split("\n")[lineOf(text, problem.at) - 1].trim() }))
  }).map((problem) => ({ rule: problem.rule, file: problem.file, line: problem.line, text: problem.text }))
}

/** The problems no exception in `allow` covers, and the exceptions that cover nothing. */
export function unexcused(problems, allow) {
  const covers = (entry, problem) => entry.rule === problem.rule && entry.file === problem.file && problem.text.includes(entry.text)
  const missing = allow.filter((entry) => !entry.reason?.trim() || !RULES[entry.rule] || !entry.text)
  return { problems: problems.filter((problem) => !allow.some((entry) => covers(entry, problem))), unused: allow.filter((entry) => !problems.some((problem) => covers(entry, problem))), missing }
}

/**
 * `text` with what is not code blanked to spaces, its length and line breaks kept: comments, the
 * contents of strings, of templates (their ${} parts stay code) and of regular expression literals.
 * Quotes and slashes stay, so "a" reads "_" ... as " ". JSX text is read as code.
 */
export function codeOnly(text) {
  const out = text.split("")
  const blank = (from, to) => { for (let index = from; index < to; index++) if (out[index] !== "\n") out[index] = " " }
  const templates = []
  let last = ""
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (templates.length && char === "}" && templates.at(-1) === 0) {
      templates.pop()
      index = template(index + 1)
      // A template's end is a value; its next ${ opens code, where a slash starts a regular expression.
      last = text[index - 1]
      continue
    }
    if (char === "/" && text[index + 1] === "/") {
      const end = text.indexOf("\n", index)
      blank(index, end === -1 ? text.length : end)
      index = end === -1 ? text.length : end
      continue
    }
    if (char === "/" && text[index + 1] === "*") {
      const end = text.indexOf("*/", index + 2)
      blank(index, end === -1 ? text.length : end + 2)
      index = end === -1 ? text.length : end + 2
      continue
    }
    if (char === "\"" || char === "'") {
      let end = index + 1
      while (end < text.length && text[end] !== char && text[end] !== "\n") end += text[end] === "\\" ? 2 : 1
      blank(index + 1, end)
      index = end + 1
      last = char
      continue
    }
    if (char === "`") {
      index = template(index + 1)
      last = text[index - 1]
      continue
    }
    if (char === "/" && regexAllowed(last, text, index)) {
      let end = index + 1
      let inClass = false
      while (end < text.length && text[end] !== "\n" && (inClass || text[end] !== "/")) {
        if (text[end] === "\\") end++
        else if (text[end] === "[") inClass = true
        else if (text[end] === "]") inClass = false
        end++
      }
      blank(index + 1, end)
      index = end + 1
      while (/[a-z]/.test(text[index] ?? "")) index++
      last = "/"
      continue
    }
    if (templates.length && char === "{") templates[templates.length - 1]++
    if (templates.length && char === "}") templates[templates.length - 1]--
    if (!/\s/.test(char)) last = /[\w$]/.test(char) ? wordBefore(text, index + 1) : char
    index++
  }
  return out.join("")

  // Blanks a template's text from `start` to its closing backtick or its next ${, where code resumes.
  function template(start) {
    let end = start
    while (end < text.length && text[end] !== "`" && !(text[end] === "$" && text[end + 1] === "{")) end += text[end] === "\\" ? 2 : 1
    blank(start, end)
    if (text[end] === "$") {
      templates.push(0)
      return end + 2
    }
    return end + 1
  }
}

// Whether a slash at `index` starts a regular expression: after an operator, an opening bracket, a
// spread or a keyword, not after a value.
function regexAllowed(last, text, index) {
  if (text[index + 1] === "/" || text[index + 1] === "*") return false
  return last === "" || last === "." && /\.\.\.\s*$/.test(text.slice(Math.max(0, index - 16), index)) ||/^[(,=:[!&|?{};+\-*%<>~^]$/.test(last) || ["return", "typeof", "case", "do", "else", "in", "of", "void", "yield", "await", "delete", "throw", "new"].includes(last)
}

function wordBefore(text, end) {
  let start = end
  while (start > 0 && /[\w$]/.test(text[start - 1])) start--
  return text.slice(start, end)
}

function lineOf(text, at) {
  return text.slice(0, at).split("\n").length
}

// The index just past the bracket matching the one at `open` in masked code.
export function closing(masked, open) {
  const pairs = { "(": ")", "[": "]", "{": "}" }
  const stack = []
  for (let index = open; index < masked.length; index++) {
    const char = masked[index]
    if (pairs[char]) stack.push(pairs[char])
    else if (char === stack.at(-1)) {
      stack.pop()
      if (!stack.length) return index + 1
    }
  }
  return masked.length
}

// A call's arguments as [from, to] ranges of masked code, split at its top-level commas.
function argumentsOf(masked, open) {
  const end = closing(masked, open) - 1
  const ranges = []
  let depth = 0
  let from = open + 1
  for (let index = open + 1; index < end; index++) {
    if ("([{".includes(masked[index])) depth++
    else if (")]}".includes(masked[index])) depth--
    else if (masked[index] === "," && depth === 0) {
      ranges.push([from, index])
      from = index + 1
    }
  }
  if (masked.slice(from, end).trim()) ranges.push([from, end])
  return ranges
}

// The function body around `at`: from its innermost enclosing { to the matching }.
function enclosing(masked, at) {
  let depth = 0
  for (let index = at; index >= 0; index--) {
    if (masked[index] === "}") depth++
    else if (masked[index] === "{") {
      if (depth === 0) return [index, closing(masked, index)]
      depth--
    }
  }
  return [0, masked.length]
}

function calls(masked, name) {
  return [...masked.matchAll(new RegExp(`(?<![\\w$.])${name}\\(`, "g"))].filter((match) => !/\bfunction\s*\*?\s*$/.test(masked.slice(Math.max(0, match.index - 20), match.index)))
}

// Whether `text` imports `name` from node:child_process (a function of its own by that name is not it).
function childProcess(text, name) {
  return new RegExp(`import\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*"(?:node:)?child_process"`).test(text)
}

export function spawnErrors(text, masked = codeOnly(text)) {
  if (!childProcess(text, "spawn")) return []
  return calls(masked, "spawn").flatMap((match) => {
    const end = closing(masked, match.index + match[0].length - 1)
    if (/^\s*\.(?:on|once)\(\s*["']error["']/.test(text.slice(end))) return []
    const name = /(?:const|let|var)\s+([\w$]+)\s*=\s*$|([\w$.]+)\s*=\s*$/.exec(masked.slice(Math.max(0, match.index - 80), match.index))
    const child = name?.[1] ?? name?.[2]
    if (!child) return [{ rule: "spawn-error", at: match.index }]
    // The listener may be added anywhere in the function that spawned it, after the spawn: up to the
    // end of the outermost function around it.
    const body = text.slice(match.index, outermost(masked, match.index))
    const escaped = child.replace(/[.$]/g, "\\$&")
    const heard = new RegExp(`${escaped}\\s*\\.(?:on|once|prependListener)\\(\\s*["']error["']|\\b(?:once|finished)\\(\\s*${escaped}\\b`).test(body)
    return heard ? [] : [{ rule: "spawn-error", at: match.index }]
  })
}

// The end of the outermost block around `at` (a top-level function's body).
function outermost(masked, at) {
  const opened = []
  for (let index = 0; index < at; index++) {
    if (masked[index] === "{") opened.push(index)
    else if (masked[index] === "}") opened.pop()
  }
  return opened.length ? closing(masked, opened[0]) : masked.length
}

export function execLimits(text, masked = codeOnly(text)) {
  if (!childProcess(text, "execFile")) return []
  return calls(masked, "execFile").flatMap((match) => {
    const open = match.index + match[0].length - 1
    const call = masked.slice(open, closing(masked, open))
    return /\btimeout\b/.test(call) && /\bmaxBuffer\b/.test(call) ? [] : [{ rule: "exec-limits", at: match.index }]
  })
}

export function syncSpawns(text, masked = codeOnly(text)) {
  return ["spawnSync", "execFileSync", "execSync"].filter((name) => childProcess(text, name)).flatMap((name) => calls(masked, name).map((match) => ({ rule: "plugin-sync-spawn", at: match.index })))
}

// The plugin modules (src/*-plugin.js, the modules the runtime loads) and every module they import.
function pluginModules(files, sources) {
  const found = new Set()
  const visit = (file) => {
    if (found.has(file) || !sources.has(file)) return
    found.add(file)
    for (const match of codeOnlyImports(sources.get(file))) visit(path.posix.normalize(path.posix.join(path.posix.dirname(file), match)))
  }
  files.filter((file) => /^src\/[^/]+-plugin\.js$/.test(file)).forEach(visit)
  return found
}

function codeOnlyImports(text) {
  return [...text.matchAll(/^\s*(?:import|export)\s[^;]*?\bfrom\s+"(\.{1,2}\/[^"]+)"|^\s*import\s+"(\.{1,2}\/[^"]+)"/gm)].map((match) => match[1] ?? match[2])
}

export function thenParse(text, masked = codeOnly(text)) {
  return [...masked.matchAll(/\.then\(/g)].flatMap((match) => {
    const open = match.index + match[0].length - 1
    const args = argumentsOf(masked, open)
    // A .catch( right after it takes the parse error too.
    const caught = /^\s*\.catch\(/.test(masked.slice(closing(masked, open)))
    return args.length >= 2 && !caught && /\bJSON\.parse\b/.test(masked.slice(...args[0])) ? [{ rule: "then-parse", at: match.index }] : []
  })
}

// A constant: a name in capitals, a member of one, or text escaped with escapeRegExp (one value, or a list mapped through it).
const CONSTANT = /^(?:[A-Z][A-Z0-9_]*(?:\.[\w$]+)*|escapeRegExp\([^]*\)|[^]*\.map\(escapeRegExp\)[^]*)$/

export function regexpEscapes(text, masked = codeOnly(text)) {
  return [...masked.matchAll(/\bnew RegExp\(/g)].flatMap((match) => {
    const open = match.index + match[0].length - 1
    const [first] = argumentsOf(masked, open)
    if (!first) return []
    const source = text.slice(...first).trim()
    const parts = /^(?:[\w.]+)?`/.test(source) ? interpolations(text, masked, first[0]) : masked.slice(...first).includes("+") ? concatenated(text, masked, first) : []
    return parts.some((part) => !CONSTANT.test(part.trim())) ? [{ rule: "regexp-escape", at: match.index }] : []
  })
}

// The expressions a template starting at or after `from` interpolates.
function interpolations(text, masked, from) {
  const start = masked.indexOf("`", from)
  const end = masked.indexOf("`", start + 1)
  return [...masked.slice(start, end).matchAll(/\$\{/g)].map((found) => {
    const open = start + found.index + 1
    return text.slice(open + 1, closing(masked, open) - 1)
  })
}

// The operands of a + concatenation that are not string literals.
function concatenated(text, masked, [from, to]) {
  const operands = []
  let depth = 0
  let start = from
  for (let index = from; index <= to; index++) {
    if (index < to && "([{".includes(masked[index])) depth++
    else if (index < to && ")]}".includes(masked[index])) depth--
    else if (index === to || masked[index] === "+" && depth === 0) {
      operands.push(text.slice(start, index).trim())
      start = index + 1
    }
  }
  return operands.filter((operand) => !/^(["'`]).*\1$/s.test(operand))
}

export function endedStates(text, masked = codeOnly(text)) {
  return [...masked.matchAll(/\[/g)].flatMap((match) => {
    const inside = text.slice(match.index, closing(masked, match.index))
    const strings = new Set([...inside.matchAll(/"([a-z-]+)"/g)].map((found) => found[1]))
    // The five, or the five and one more (queued as well): not a longer list that merely holds them.
    return ENDED_STATES.every((state) => strings.has(state)) && strings.size <= ENDED_STATES.length + 1 && !masked.slice(match.index + 1, closing(masked, match.index) - 1).includes("[") ? [{ rule: "ended-states", at: match.index }] : []
  })
}

// words: how often each name occurs in all the sources (wordCounts); an export whose name occurs only
// where it is declared is used nowhere.
export function deadExports(text, words) {
  return [...text.matchAll(/^export\s+(?:async\s+)?(?:function\s*\*?|const|let|class)\s+([\w$]+)/gm)]
    .filter((match) => (words.get(match[1]) ?? 0) <= 1).map((match) => ({ rule: "dead-export", at: match.index }))
}

export function wordCounts(sources) {
  const counts = new Map()
  for (const text of sources.values()) for (const [word] of text.matchAll(/[\w$]+/g)) counts.set(word, (counts.get(word) ?? 0) + 1)
  return counts
}

// The exported async functions of the tree, by name: a call of one that floats is a floating promise
// in another module too.
function exportedAsync(files, sources) {
  return new Set(files.flatMap((file) => [...sources.get(file).matchAll(/export\s+async\s+function\s*\*?\s*([\w$]+)/g)].map((match) => match[1])))
}

/**
 * Calls of an async function (one of the file's own, or one it imports that the tree exports) whose
 * promise floats: a call standing as a statement, or the body of an arrow, or a function given by
 * name to a timer, an event or forEach, with no await, return, catch or second then handler. The
 * shapes of the sweep's floating2.mjs and floating3.mjs.
 */
export function floatingPromises(text, exported = new Set(), masked = codeOnly(text)) {
  const own = new Set([...[...masked.matchAll(/async\s+function\s*\*?\s*([\w$]+)/g)].map((match) => match[1]), ...[...masked.matchAll(/(?:const|let)\s+([\w$]+)\s*=\s*async\b/g)].map((match) => match[1])])
  const imported = [...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*"\.\.?\//g)].flatMap((match) => match[1].split(",").map((name) => name.trim())).filter((name) => exported.has(name))
  const names = new Set([...own, ...imported])
  const lines = masked.split("\n")
  const starts = lines.reduce((all, line) => [...all, all.at(-1) + line.length + 1], [0])
  return lines.flatMap((line, index) => {
    const statement = line.match(/^\s*(void\s+)?([\w$]+)\(/)
    const hits = [
      ...statement && names.has(statement[2]) ? [["statement", statement[2], line.indexOf(`${statement[2]}(`)]] : [],
      ...[...line.matchAll(/(?:=>\s*\{?\s*|[;{]\s*)(void\s+)?([\w$]+)\(/g)].filter((match) => names.has(match[2]) && !(statement && match.index === 0))
        .map((match) => ["call", match[2], match.index + match[0].length - match[2].length - 1]),
      ...[...line.matchAll(/\b(?:setTimeout|setInterval|setImmediate|on|once|addEventListener|forEach|onDispose|onCleanup)\(\s*(?:"[^"]*",\s*)?([\w$]+)\s*[,)]/g)].filter((match) => names.has(match[1])).map((match) => ["ref", match[1], match.index]),
    ]
    return hits.filter(([kind, , at]) => {
      if (kind === "ref") return true
      const before = line.slice(0, at)
      if (/\b(await|return)\s*$|=\s*$|\(\s*$|\?\s*$|:\s*$|&&\s*$|\|\|\s*$|,\s*$/.test(before.replace(/void\s*$/, ""))) return false
      if (/=>\s*$/.test(before) && !/\b(on|once|addEventListener|forEach|setTimeout|setInterval|setImmediate|onDispose|onCleanup|queueMicrotask)\(/.test(before)) return false
      // An arrow handed to then, catch or finally returns its promise into that chain.
      if (/\.(?:then|catch|finally)\(\s*(?:\([^()]*\)|[\w$]+)\s*=>\s*$/.test(before)) return false
      const call = starts[index] + at
      // An element of a list or an argument (Promise.all([a(), b()])) is not a statement.
      if (kind === "statement" && /^\s*[,)\]]/.test(masked.slice(closing(masked, masked.indexOf("(", call))))) return false
      return !handled(masked, call)
    }).map(() => ({ rule: "floating-promise", at: starts[index] }))
  })
}

// Whether the call at `at` ends in a chain with .catch( or a .then( given two handlers.
function handled(masked, at) {
  let end = closing(masked, masked.indexOf("(", at))
  const methods = []
  for (let found = /^\s*\.([\w$]+)\(/.exec(masked.slice(end)); found; found = /^\s*\.([\w$]+)\(/.exec(masked.slice(end))) {
    const open = end + found[0].length - 1
    methods.push({ name: found[1], args: argumentsOf(masked, open).length })
    end = closing(masked, open)
  }
  return methods.some((method) => method.name === "catch" || method.name === "then" && method.args >= 2)
}

async function sourcesOf(root) {
  const found = await Promise.all(["src", "bin", "test", "acceptance"].filter((folder) => existsSync(path.join(root, folder))).map(async (folder) =>
    (await readdir(path.join(root, folder), { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile() && /\.(?:m?js|jsx)$/.test(entry.name) && !entry.parentPath.includes("node_modules"))
      .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))))
  return new Map(await Promise.all(found.flat().map(async (file) => [file, await readFile(path.join(root, file), "utf8")])))
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const root = fileURLToPath(new URL("..", import.meta.url))
  const allow = JSON.parse(await readFile(new URL("./lint-allow.json", import.meta.url), "utf8"))
  const result = unexcused(lint(await sourcesOf(root)), allow)
  result.problems.forEach((problem) => console.error(`${problem.file}:${problem.line}: ${problem.rule}: ${RULES[problem.rule]}\n    ${problem.text.slice(0, 200)}`))
  result.unused.forEach((entry) => console.error(`test/lint-allow.json: the ${entry.rule} exception for ${entry.file} ("${entry.text}") matches nothing; remove it`))
  result.missing.forEach((entry) => console.error(`test/lint-allow.json: the exception for ${entry.file} needs a known rule, the text it covers and a reason`))
  const failed = result.problems.length + result.unused.length + result.missing.length
  if (failed) console.error(`${result.problems.length} lint problem${result.problems.length === 1 ? "" : "s"} (rules in test/lint.js; justified exceptions go in test/lint-allow.json with a reason)`)
  else console.log(`Linted ${Object.keys(RULES).length} rules with ${allow.length} justified exceptions`)
  process.exitCode = failed ? 1 : 0
}
