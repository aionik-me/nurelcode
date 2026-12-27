import { execFile } from "node:child_process"
import { closing, codeOnly } from "./lint.js"

// Free names (npm run typecheck): a name a file uses that nothing declares, not the file, not an
// import and not a global, such as a call of rm(...) left behind when a merge dropped its import.
// It is a ReferenceError only when that line runs; neither the syntax check nor the link check sees
// it. The scopes are Bun's own: its minifier renames every name a file binds, in whatever scope, and
// keeps every name it does not bind. So each identifier is first given a mark (MARK), the file is
// minified, and a marked name still standing where a value is read (not a property, an object key,
// a method or class member name, an import or an exported name) is bound by nothing in the file.
const MARK = "__nurel_free__"

// Never marked: keywords, words a mark would turn into another program (get, set, static, async, of,
// as, from, constructor, accessor), and the names every scope has. A free name among them goes unseen.
const UNMARKED = new Set(["break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "else", "enum", "export", "extends",
  "false", "finally", "for", "function", "if", "import", "in", "instanceof", "new", "null", "return", "super", "switch", "this", "throw", "true", "try",
  "typeof", "var", "void", "while", "with", "yield", "let", "static", "implements", "interface", "package", "private", "protected", "public", "await",
  "async", "of", "get", "set", "as", "from", "constructor", "accessor", "undefined", "arguments", "eval", "NaN", "Infinity"])

// Names every file may use: Node's globals (the process reading this has them all) and Bun's. A .cjs
// file also has CommonJS's module names, and a .jsx view the helpers Bun's JSX transform calls
// (jsxDEV, Fragment; the runtime's Bun gives them a suffix, jsxDEV_7x81h0kn).
const GLOBALS = new Set([...Object.getOwnPropertyNames(globalThis), "Bun"])
const COMMONJS = new Set(["require", "module", "exports", "__dirname", "__filename"])
const JSX = /^(?:jsxDEV|jsxs?|Fragment)(?:_\w+)?$/

// Runs inside Bun: each file (a .jsx view as the JavaScript its transform makes) marked, minified
// and read for the marked names left standing.
const SCAN = `
const { freeIn, marked } = await import(process.env.NURELCODE_FREE_MODULE)
const jsx = new Bun.Transpiler({ loader: "jsx" })
const minifier = new Bun.Transpiler({ loader: "js", minify: { identifiers: true, syntax: false, whitespace: false } })
const sources = JSON.parse(await Bun.stdin.text())
console.log(JSON.stringify(Object.entries(sources).map(([file, text]) => {
  try {
    return { file, names: freeIn(minifier.transformSync(marked(file.endsWith(".jsx") ? jsx.transformSync(text) : text))) }
  } catch (error) {
    return { file, error: (error.errors ?? [error]).map((each) => each.message ?? String(each)).join("; ") }
  }
})))
`

// An identifier: not a property after a dot (a spread's three dots are not one), a private #name,
// a number's letters, a regular expression's flags or the $ of a template's ${.
const WORD = /(?<![\w$#/])(?<!(?<!\.\.)\.)(?!\$\{)[A-Za-z_$][\w$]*/g
const MARKED = /(?<![\w$#])(?<!(?<!\.\.)\.)([A-Za-z_$][\w$]*)__nurel_free__(?![\w$])/g

/**
 * The free names of `sources` (relative path -> text) as the Bun `bun` scopes them, [{ file, name,
 * line }], and [{ file, error }] for a file it could not read.
 */
export function freeNames(sources, bun) {
  return new Promise((resolve, reject) => {
    const child = execFile(bun, ["-e", SCAN], { env: { ...process.env, BUN_BE_BUN: "1", NURELCODE_FREE_MODULE: import.meta.url }, timeout: 120000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) return reject(new Error(`${bun} could not look for free names: ${error.message}\n${stderr}`))
      resolve(JSON.parse(stdout.trim().split("\n").at(-1)).flatMap((report) => report.error ? [{ file: report.file, error: report.error }]
        : report.names.filter((name) => !GLOBALS.has(name) && !(report.file.endsWith(".cjs") && COMMONJS.has(name)) && !(report.file.endsWith(".jsx") && JSX.test(name))).map((name) => ({ file: report.file, name, line: firstLine(sources.get(report.file), name) }))))
    })
    child.stdin.end(JSON.stringify(Object.fromEntries(sources)))
  })
}

/** `text` (JavaScript) with MARK after each identifier but the UNMARKED words. */
export function marked(text) {
  const ends = [...codeOnly(text).matchAll(WORD)].filter((match) => !UNMARKED.has(match[0])).map((match) => match.index + match[0].length)
  return [0, ...ends].map((start, index) => text.slice(start, ends[index])).join(MARK)
}

/** The marked names `code` (minified marked JavaScript) reads as values, each once. */
export function freeIn(code) {
  const masked = codeOnly(code)
  const members = classMembers(masked)
  // Imports, and re-exports (export { a } from, export * from): names of other modules. Bun prints a
  // long list over several lines.
  const imports = [...masked.matchAll(/^[ \t]*(?:import\b[^;]*?\bfrom\s*"[^"\n]*"|export\s*(?:\*[^;{"]*|\{[^}]*\})\s*from\s*"[^"\n]*")/gm)].map((match) => [match.index, match.index + match[0].length])
  // An exported declaration keeps its name, and so does a local name an export list gives out.
  const exported = new Set([...masked.matchAll(/^export\s+(?:default\s+)?(?:async\s+)?(?:function\s*\*?|class|const|let|var)\s*([\w$]+)/gm), ...masked.matchAll(/^export\s*\{([^}]*)\}(?!\s*from\b)/gm)]
    .flatMap((match) => match[1].match(/[\w$]+/g) ?? []).map((name) => name.replace(MARK, "")))
  return [...new Set([...masked.matchAll(MARKED)]
    .filter((match) => !members.has(match.index) && !imports.some(([from, to]) => match.index >= from && match.index < to) && read(masked, match.index, match.index + match[0].length))
    .map((match) => match[1]))].filter((name) => !exported.has(name))
}

// The line of `name`'s first appearance in `text`, a property after a dot aside: in its code, else
// anywhere (codeOnly reads a JSX closing tag's slash as the start of a regular expression).
function firstLine(text, name) {
  const word = new RegExp(`(?<![\\w$#])(?<!(?<!\\.\\.)\\.)${name.replace(/\$/g, "\\$")}(?![\\w$])`)
  const at = codeOnly(text).search(word)
  return text.slice(0, at === -1 ? Math.max(text.search(word), 0) : at).split("\n").length
}

// Whether the marked word from `at` to `end` of Bun's printed code is read as a value: not an object
// key (Bun prints a key's colon right after it and a conditional's with a space before), a method (its
// parameters followed by its body), or a label or typeof's operand.
function read(masked, at, end) {
  const before = masked.slice(masked.lastIndexOf("\n", at) + 1, at)
  if (/\b(?:break|continue|typeof)\s+$/.test(before)) return false
  if (masked[end] === ":" && !/\bcase\s+$/.test(before)) return false
  return !(masked[end] === "(" && /^\s*\{/.test(masked.slice(closing(masked, end))))
}

// Where each class member's name starts in Bun's printed code: the first word, after its modifiers,
// of each line directly inside a class body (a field's name reads like an assignment otherwise).
function classMembers(masked) {
  return new Set([...masked.matchAll(/(?<![\w$.])class\b(?!\s*:)/g)].flatMap((match) => {
    const open = masked.indexOf("{", match.index)
    const close = closing(masked, open) - 1
    const starts = []
    let depth = 0
    for (let index = open + 1; index < close; index++) {
      if ("({[".includes(masked[index])) depth++
      else if (")}]".includes(masked[index])) depth--
      else if (masked[index] === "\n" && depth === 0) {
        const key = /^[ \t]*(?:(?:static|async|get|set|accessor)[ \t]+|\*[ \t]*)*#?([A-Za-z_$][\w$]*)/.exec(masked.slice(index + 1, index + 200))
        if (key) starts.push(index + 1 + key[0].length - key[1].length)
      }
    }
    return starts
  }))
}
