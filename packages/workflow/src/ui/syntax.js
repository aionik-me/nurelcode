// The editor's syntax colors: a line tokenizer for the languages a project usually holds. The
// editor paints only the lines on screen, so each line is tokenized alone, starting in the state
// the line above ended in. A state is a plain string, "" at top level, so the editor can keep one
// per line and compare them with ===; it names what is still open at the end of a line, such as a
// block comment, a template literal or a fenced code block.
//
// Each language has a list of rules per state. A state's rules compile to one sticky regular
// expression: the first rule that matches where the line has got to makes the next token, and
// may move to another state. Anything no rule matches is plain text. Every rule consumes at least
// one character and none can backtrack catastrophically, so a line costs time linear in its length.

// Every kind tokenizeLine can return.
export const KINDS = ["text", "keyword", "string", "number", "comment", "function", "type", "constant", "operator", "punctuation", "property", "tag", "attribute", "variable", "heading", "emphasis", "strong", "code", "link", "quote"]

// Lines longer than this are tokenized up to it; the rest is one "text" token and the state at
// the cut carries on.
export const LONG_LINE = 5000

// The language for a file name ("" for plain text): by extension or whole name, case-insensitive.
export function languageOf(name) {
  const base = `${name ?? ""}`.split(/[\\/]/).at(-1).toLowerCase()
  if (NAMES.has(base)) return NAMES.get(base)
  if (/^(?:docker|container)file\./.test(base)) return "dockerfile"
  const dot = base.lastIndexOf(".")
  return dot > 0 ? EXTENSIONS.get(base.slice(dot + 1)) ?? "" : ""
}

// One line's tokens and the state the next line starts in. Tokens are { start, end, kind } in
// UTF-16 indexes, contiguous over the whole line; an unknown state counts as the top level.
export function tokenizeLine(line, language, state = "") {
  const states = LANGUAGES.get(language)
  if (!states) return { tokens: line ? [{ start: 0, end: line.length, kind: "text" }] : [], state: "" }
  const text = line.length > LONG_LINE ? line.slice(0, LONG_LINE) : line
  const tokens = []
  // This runs for every line the editor shows, so it is a plain loop over mutable locals.
  let current = states.has(state) ? state : ""
  let rules = states.get(current)
  let pos = 0
  while (pos < text.length) {
    rules.pattern.lastIndex = pos
    const match = rules.pattern.exec(text)
    let rule = 1
    while (match[rule] === undefined) rule++
    const action = rules.actions[rule - 1]
    const end = pos + match[0].length
    const kind = action.classify ? action.classify(match[0], text, pos, end) : action.kind
    const last = tokens[tokens.length - 1]
    const merges = last !== undefined && last.kind === kind
    if (merges) last.end = end
    if (!merges) tokens.push({ start: pos, end, kind })
    if (action.next !== undefined) {
      current = action.next
      rules = states.get(current)
    }
    pos = end
  }
  if (text !== line) tokens.push({ start: text.length, end: line.length, kind: "text" })
  return { tokens, state: current }
}

const set = (words) => new Set(words.split(" "))
const table = (lists) => new Map(Object.entries(lists).flatMap((entry) => entry[1].split(" ").map((key) => [key, entry[0]])))

const EXTENSIONS = table({
  javascript: "js mjs cjs jsx",
  typescript: "ts mts cts tsx",
  json: "json jsonc json5 jsonl ndjson geojson webmanifest code-workspace",
  python: "py pyi pyw",
  go: "go",
  rust: "rs",
  shell: "sh bash zsh fish ksh",
  markdown: "md mdx markdown mkd",
  css: "css scss less pcss",
  html: "html htm xhtml xml svg vue svelte xsl xslt xsd plist",
  yaml: "yml yaml",
  toml: "toml",
  c: "c h cc cpp cxx c++ hpp hxx hh ino",
  java: "java",
  dockerfile: "dockerfile",
  sql: "sql",
  ruby: "rb rake gemspec",
})

const NAMES = table({
  json: ".babelrc .eslintrc .prettierrc .swcrc .jshintrc composer.lock flake.lock",
  shell: ".bashrc .bash_profile .bash_login .bash_logout .bash_aliases .zshrc .zprofile .zshenv .zlogin .zlogout .profile .kshrc .envrc .env",
  dockerfile: "dockerfile containerfile",
  ruby: "gemfile rakefile podfile vagrantfile brewfile",
  toml: "cargo.lock poetry.lock pipfile uv.lock",
  yaml: ".clang-format",
})

// A quoted string on one line: escapes never end it, and an unclosed one runs to the line's end.
const quoted = (quote, prefix = "") => new RegExp(String.raw`${prefix}${quote}[^${quote}\\]*(?:\\.[^${quote}\\]*)*(?:${quote}|\\?$)`)
const NUMBER = /0[xX][\da-fA-F_]+\w*|0[bBoO][0-7_]+\w*|(?:\d[\d_]*(?:\.(?!\.)[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?\w*/
// A "/" that starts a comment is never an operator, so a run of operators stops before one.
const OPERATOR = /(?:[=+\-*%&|^!<>?:~]|\/(?![/*]))+/
const PUNCTUATION = /[()[\]{};,.]/
const TRIPLE_DOUBLE = /[^"\\]*(?:(?:\\.|"(?!""))[^"\\]*)*"""/
const TRIPLE_SINGLE = /[^'\\]*(?:(?:\\.|'(?!''))[^'\\]*)*'''/
// A JavaScript regular expression starts only where a value can, so a division is never one; it
// must close on its line. A character class may not hold an unescaped "[", which keeps a failed
// attempt short on a line of many "/[".
const REGEX_LITERAL = /\/(?![*/])(?<=(?:^|[=(,:;!&|?{[+\-~^]|\b(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await))\s*\/)(?:[^/\\[]|\\.|\[(?:[^\]\\[]|\\.)*\])+\/[dgimsuyv]*/
const CALL = /[ \t]*\(/y

function calls(line, end) {
  CALL.lastIndex = end
  return CALL.test(line)
}

// Identifiers by what they are: a member after ".", a word of the language, a call, then by
// convention ALL_CAPS for constants and Capitalized for types (except in caseless languages).
function words(lists) {
  const keywords = set(lists.keywords)
  const constants = set(lists.constants)
  const types = set(lists.types ?? "")
  return (word, line, start, end) => {
    if (line.charCodeAt(start - 1) === 46 && line.charCodeAt(start - 2) !== 46) return calls(line, end) ? "function" : "property"
    const key = lists.caseless ? word.toLowerCase() : word
    if (keywords.has(key)) return "keyword"
    if (constants.has(key)) return "constant"
    if (types.has(key)) return "type"
    if (calls(line, end)) return "function"
    const first = word.charCodeAt(0)
    if (lists.caseless || first < 65 || first > 90) return "text"
    return word.length > 1 && word === word.toUpperCase() ? "constant" : "type"
  }
}

// A construct that may run past the end of its line, such as a block comment: rules for finding
// it closed on the line or still open at its end, and the rules of the state it leaves open,
// which close it and go back to `back`.
function region(open, close, kind, state, back = "") {
  return {
    rules: [[new RegExp(`(?:${open.source})(?:${close.source})`), kind], [new RegExp(`(?:${open.source}).*`), kind, state]],
    inside: [[close, kind, back], [/.+/, kind]],
  }
}

// Each rule is [pattern, kind or classifier, next state]. A state's patterns become the
// alternatives of one expression, with a catch-all last; rules use only non-capturing groups, so
// capture group i + 1 is rule i. The catch-all takes a whole word or run of spaces: were it to take
// one character, a rule that scans a long word and then fails would scan it again from each of
// its characters.
function compile(states) {
  return new Map(Object.entries(states).map((entry) => {
    const rules = [...entry[1], [/\w+|\s+|./, "text"]]
    return [entry[0], {
      pattern: new RegExp(rules.map((rule) => `(${rule[0].source})`).join("|"), "ys"),
      actions: rules.map((rule) => ({ kind: typeof rule[1] === "string" ? rule[1] : "text", classify: typeof rule[1] === "function" ? rule[1] : undefined, next: rule[2] })),
    }]
  }))
}

const BLOCK_COMMENT = region(/\/\*/, /.*?\*\//, "comment", "/*")
const HTML_COMMENT = region(/<!--/, /.*?-->/, "comment", "<!--")

// The C family shares comments, numbers, identifiers and operators; each language adds its own
// strings and extras ahead of them.
function cFamily(lists, extra, states = {}) {
  return compile({
    "": [
      [/\s+/, "text"],
      [/\/\/.*/, "comment"],
      ...BLOCK_COMMENT.rules,
      ...extra,
      [NUMBER, "number"],
      [lists.identifier ?? /[A-Za-z_]\w*/, words(lists)],
      [OPERATOR, "operator"],
      [PUNCTUATION, "punctuation"],
    ],
    "/*": BLOCK_COMMENT.inside,
    ...states,
  })
}

const JS_KEYWORDS = "break case catch class const continue debugger default delete do else export extends finally for function if import in instanceof let new return super switch throw try typeof var void while with yield async await of as from static"
const JS_CONSTANTS = "true false null undefined NaN Infinity this"
const TEMPLATE = region(/`/, /[^`\\]*(?:\\.[^`\\]*)*`/, "string", "`")
const JS_EXTRA = [
  [/^#!.*/, "comment"],
  [quoted('"'), "string"],
  [quoted("'"), "string"],
  ...TEMPLATE.rules,
  [REGEX_LITERAL, "string"],
  [/@[A-Za-z_$][\w$.]*/, "attribute"],
  [/#[A-Za-z_$][\w$]*/, "property"],
]
const GO_RAW = region(/`/, /[^`]*`/, "string", "`")
const JAVA_BLOCK = region(/"""/, TRIPLE_DOUBLE, "string", '"""')

const PY_PREFIX = "[rRbBuUfFtT]{0,2}"
const PY_DOUBLE = region(new RegExp(`${PY_PREFIX}"""`), TRIPLE_DOUBLE, "string", '"""')
const PY_SINGLE = region(new RegExp(`${PY_PREFIX}'''`), TRIPLE_SINGLE, "string", "'''")
const python = compile({
  "": [
    [/\s+/, "text"],
    [/#.*/, "comment"],
    ...PY_DOUBLE.rules,
    ...PY_SINGLE.rules,
    [quoted('"', PY_PREFIX), "string"],
    [quoted("'", PY_PREFIX), "string"],
    [/@(?<=^\s*@)[\w.]+/, "attribute"],
    [/@/, "operator"],
    [/(?<=\bdef\s+)[A-Za-z_]\w*/, "function"],
    [/(?<=\bclass\s+)[A-Za-z_]\w*/, "type"],
    [NUMBER, "number"],
    [/[A-Za-z_]\w*/, words({
      keywords: "and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield",
      constants: "True False None self cls",
      types: "int float str bool bytes bytearray list dict set tuple frozenset object complex type",
    })],
    [OPERATOR, "operator"],
    [PUNCTUATION, "punctuation"],
  ],
  '"""': PY_DOUBLE.inside,
  "'''": PY_SINGLE.inside,
})

// Shell strings may run over several lines; inside double quotes, variables still show.
const SHELL_SINGLE = region(/'/, /[^']*'/, "string", "'")
const SHELL_VARIABLE = /\$(?:\{[^}]*\}?|[A-Za-z_]\w*|[0-9@#?$!*-])/
const SHELL_KEYWORDS = set("if then else elif fi for while until do done case esac function in select return local export readonly declare typeset unset shift break continue exit source eval exec trap")
const shell = compile({
  "": [
    [/\s+/, "text"],
    [/(?<![^\s;|&(){}])#.*/, "comment"],
    [/\\.?/, "text"],
    ...SHELL_SINGLE.rules,
    [/\$'(?:[^'\\]|\\.)*'?/, "string"],
    [/"/, "string", '"'],
    [SHELL_VARIABLE, "variable"],
    [/\$\(\(?|\$\[/, "punctuation"],
    [/`[^`]*`?/, "string"],
    [/[A-Za-z_][\w.:-]*(?=[ \t]*\(\s*\))/, "function"],
    [/[A-Za-z_]\w*(?=\+?=)/, "variable"],
    [/\d+(?=$|[\s;|&<>()])/, "number"],
    [/[^\s$'"`\\|&;<>(){}[\]=#!][^\s$'"`\\|&;<>(){}[\]=]*/, (word) => SHELL_KEYWORDS.has(word) ? "keyword" : "text"],
    [/[|&;<>!]+/, "operator"],
    [/=/, "operator"],
    [/[(){}[\]]/, "punctuation"],
  ],
  "'": SHELL_SINGLE.inside,
  '"': [
    [/[^"\\$`]+/, "string"],
    [/\\.?/, "string"],
    [SHELL_VARIABLE, "variable"],
    [/`[^`]*`?/, "string"],
    [/"/, "string", ""],
    [/\$/, "string"],
  ],
})

// JSON, with the comments, single quotes and bare keys of JSONC and JSON5.
const json = compile({
  "": [
    [/\s+/, "text"],
    [/\/\/.*/, "comment"],
    ...BLOCK_COMMENT.rules,
    [/"[^"\\]*(?:\\.[^"\\]*)*"(?=\s*:)/, "property"],
    [/'[^'\\]*(?:\\.[^'\\]*)*'(?=\s*:)/, "property"],
    [quoted('"'), "string"],
    [quoted("'"), "string"],
    [/-?(?:0[xX][\da-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/, "number"],
    [/(?:true|false|null|NaN|Infinity)(?![\w$])/, "constant"],
    [/[A-Za-z_$][\w$]*(?=\s*:)/, "property"],
    [/[A-Za-z_$][\w$]*/, "text"],
    [/[{}[\],:]/, "punctuation"],
  ],
  "/*": BLOCK_COMMENT.inside,
})

// Markdown is read a line at a time: a whole line is a heading, a quote or a rule, and only a
// fence's own marker, alone on its line, closes it.
const markdown = compile({
  "": [
    [/^ {0,3}`{3,}.*/, "code", "```"],
    [/^ {0,3}~{3,}.*/, "code", "~~~"],
    [/^ {0,3}#{1,6}(?=\s|$).*/, "heading"],
    [/^ {0,3}>.*/, "quote"],
    [/^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/, "punctuation"],
    [/^[ \t]*(?:[-*+]|\d{1,9}[.)])(?=\s|$)/, "punctuation"],
    ...HTML_COMMENT.rules,
    [/\\./, "text"],
    [/``(?:[^`]|`(?!`))+``/, "code"],
    [/`[^`]+`/, "code"],
    [/\*\*[^*\s](?:[^*]*[^*\s])?\*\*/, "strong"],
    [/(?<!\w)__[^_\s](?:[^_]*[^_\s])?__(?!\w)/, "strong"],
    [/\*[^*\s](?:[^*]*[^*\s])?\*/, "emphasis"],
    [/(?<!\w)_[^_\s](?:[^_]*[^_\s])?_(?!\w)/, "emphasis"],
    [/~~[^~\s](?:[^~]*[^~\s])?~~/, "emphasis"],
    // A link's target and an autolink stop at the next [ or <, where another could start: scanning on to
    // the line's end from every start would be quadratic in the line.
    [/!?\[[^\][]*\](?:\([^)[]*\)|\[[^\][]*\])/, "link"],
    [/<(?:https?|ftp|mailto):[^\s<>]*>|<[^\s@<>]+@[^\s@<>]+>/, "link"],
    [/https?:\/\/[^\s<>()[\]]*[^\s<>()[\].,;:!?'"]/, "link"],
    [/\|/, "punctuation"],
    [/\w+/, "text"],
  ],
  "```": [[/^ {0,3}`{3,}\s*$/, "code", ""], [/.+/, "code"]],
  "~~~": [[/^ {0,3}~{3,}\s*$/, "code", ""], [/.+/, "code"]],
  "<!--": HTML_COMMENT.inside,
})

// CSS, SCSS and Less keep how deep in braces a line starts (up to CSS_DEPTH), so declarations are
// told from selectors inside nested rules and @media blocks. In selectors, element names are
// tags, .classes types and #ids attributes; pseudo-classes, @rules and !important are keywords.
const CSS_DEPTH = 4
const CSS_NAME = String.raw`-?-?[A-Za-z_][\w-]*`
// What follows a selector's name: pseudo-classes, then "{", "," or the end of the line. The look
// ahead is bounded (three pseudo-classes, parentheses without nested ones) so that trying it at
// every name of a long line stays linear.
const CSS_PSEUDOS = String.raw`(?:\([^()]*\))?(?:::?[\w-]+(?:\([^()]*\))?){0,3}\s*(?:[,{]|$)`
const CSS_NUMBER = /[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?(?:%|[A-Za-z]+)?/
const css = compile(Object.fromEntries(Array.from({ length: CSS_DEPTH + 1 }, (_, depth) => {
  const braces = "{".repeat(depth)
  const comment = region(/\/\*/, /.*?\*\//, "comment", `/*${braces}`, braces)
  const selectors = depth === 0
    ? [
      [new RegExp(`(?<=\\(\\s*)${CSS_NAME}(?=\\s*:)`), "property"],
      [new RegExp(`\\.${CSS_NAME}`), "type"],
      [new RegExp(`#${CSS_NAME}`), "attribute"],
      [new RegExp(`::?${CSS_NAME}`), "keyword"],
      [CSS_NUMBER, "number"],
      [new RegExp(CSS_NAME), "tag"],
      [/[>+~*&|^=$]/, "operator"],
    ]
    : [
      [/#[\da-fA-F]{3,8}(?![\w-])/, "number"],
      [CSS_NUMBER, "number"],
      [new RegExp(`${CSS_NAME}(?=\\s*:(?!:|[\\w-]+${CSS_PSEUDOS}))`), "property"],
      [new RegExp(`${CSS_NAME}(?=::?[A-Za-z_-]|\\s*\\{)`), "tag"],
      [new RegExp(`::?${CSS_NAME}(?=${CSS_PSEUDOS})`), "keyword"],
      [new RegExp(`\\.${CSS_NAME}`), "type"],
      [new RegExp(`#${CSS_NAME}`), "attribute"],
      [new RegExp(CSS_NAME), "text"],
      [/[>+~*/&|^=%]/, "operator"],
    ]
  return [
    [braces, [
      [/\s+/, "text"],
      ...comment.rules,
      [/(?<=url\(\s*)[^)'"\s][^)]*/, "string"],
      [/\/\/.*/, "comment"],
      [quoted('"'), "string"],
      [quoted("'"), "string"],
      [/@[\w-]+/, "keyword"],
      [/![ \t]*[A-Za-z]+/, "keyword"],
      [/\$[\w-]+/, "variable"],
      [new RegExp(`${CSS_NAME}(?=\\()`), "function"],
      ...selectors,
      [/\{/, "punctuation", "{".repeat(Math.min(depth + 1, CSS_DEPTH))],
      [/\}/, "punctuation", "{".repeat(Math.max(depth - 1, 0))],
      [/[()[\],;:]/, "punctuation"],
    ]],
    [`/*${braces}`, comment.inside],
  ]
}).flat()))

// HTML, XML and SVG. Script and style contents stay plain text up to their closing tag, so a "<"
// in them never opens a tag.
const htmlTag = (after) => [
  [/\s+/, "text"],
  [/\/>/, "punctuation", ""],
  [/>/, "punctuation", after],
  [/=/, "operator"],
  [quoted('"'), "string"],
  [quoted("'"), "string"],
  [/(?<==\s*)[^\s>"'=]+/, "string"],
  [/[^\s=/>"']+/, "attribute"],
]
const HTML_SCRIPT = String.raw`[sS][cC][rR][iI][pP][tT](?![\w:.-])`
const HTML_STYLE = String.raw`[sS][tT][yY][lL][eE](?![\w:.-])`
const rawText = (name) => [[new RegExp(`<\\/(?=${name})`), "punctuation", ""], [new RegExp(`(?:[^<]|<(?!\\/${name}))+`), "text"]]
const html = compile({
  "": [
    ...HTML_COMMENT.rules,
    [/<!\[CDATA\[.*?(?:\]\]>|$)/, "string"],
    [/<![A-Za-z][^>]*>?/, "keyword"],
    [/<\?.*?(?:\?>|$)/, "keyword"],
    [/<\/?(?=[A-Za-z])/, "punctuation"],
    [new RegExp(`(?<=<)${HTML_SCRIPT}`), "tag", "<script"],
    [new RegExp(`(?<=<)${HTML_STYLE}`), "tag", "<style"],
    [/(?<=<\/?)[A-Za-z][\w:.-]*/, "tag", "<"],
    [/&(?:#\d+|#[xX][\da-fA-F]+|[A-Za-z][A-Za-z\d]*);/, "constant"],
    [/[^<&]+/, "text"],
  ],
  "<!--": HTML_COMMENT.inside,
  "<": htmlTag(""),
  "<script": htmlTag("script"),
  "<style": htmlTag("style"),
  script: rawText(HTML_SCRIPT),
  style: rawText(HTML_STYLE),
})

// YAML keys sit at the start of a line, after its indentation and any "- ", or in a flow mapping.
// A scalar is a number or a constant only when nothing but a comment follows it.
const YAML_END = String.raw`(?=\s*$|\s+#|\s*[,\]}])`
const yaml = compile({
  "": [
    [/^(?:---|\.\.\.)(?=\s|$)/, "punctuation"],
    [/^%.*/, "keyword"],
    [/\s+/, "text"],
    [/(?<!\S)#.*/, "comment"],
    [/-(?=\s|$)(?<=^\s*(?:-\s+){0,8}-)/, "punctuation"],
    [/(?<=^\s*(?:-\s+){0,8}|[{,]\s*)(?:"[^"\\]*(?:\\.[^"\\]*)*"|'[^']*(?:''[^']*)*'|(?:[^\s#'"[\]{},:&*!|>%@`-]|-(?=\S))(?:[^#,[\]{}]*?[^\s#,[\]{}])??)(?=\s*:(?:\s|$))/, "property"],
    [/:(?=\s|$)/, "punctuation"],
    [quoted('"'), "string"],
    [/'[^']*(?:''[^']*)*'?/, "string"],
    [new RegExp(`(?:true|True|TRUE|false|False|FALSE|yes|Yes|YES|no|No|NO|on|On|ON|off|Off|OFF|null|Null|NULL|~)${YAML_END}`), "constant"],
    [new RegExp(String.raw`[-+]?(?:0x[\da-fA-F]+|0o[0-7]+|\.(?:inf|Inf|INF|nan|NaN|NAN)|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][-+]?\d+)?)${YAML_END}`), "number"],
    [/(?<![^\s[{,])[&*][^\s,[\]{}]+/, "variable"],
    [/(?<![^\s[{,])![^\s,[\]{}]*/, "attribute"],
    [/(?<!\S)[|>][-+\d]*(?=\s*$|\s+#)/, "operator"],
    [/[[\]{},]/, "punctuation"],
    [/[^\s#,[\]{}:]+/, "text"],
  ],
})

const TOML_DOUBLE = region(/"""/, TRIPLE_DOUBLE, "string", '"""')
const TOML_SINGLE = region(/'''/, /.*?'''/, "string", "'''")
const toml = compile({
  "": [
    [/\s+/, "text"],
    [/#.*/, "comment"],
    [/\[\[?(?<=^\s*\[\[?)[^[\]#]*\]\]?(?=\s*(?:#|$))/, "heading"],
    ...TOML_DOUBLE.rules,
    ...TOML_SINGLE.rules,
    [/"[^"\\]*(?:\\.[^"\\]*)*"(?=\s*[=.])/, "property"],
    [/'[^']*'(?=\s*[=.])/, "property"],
    [quoted('"'), "string"],
    [/'[^']*'?/, "string"],
    [/\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}:\d{2}(?:\.\d+)?/, "number"],
    [/[+-]?(?:0x[\da-fA-F_]+|0o[0-7_]+|0b[01_]+|inf|nan|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?[\d_]+)?)(?![\w-])/, "number"],
    [/[\w-]+(?=\s*[=.])/, "property"],
    [/(?:true|false)(?![\w-])/, "constant"],
    [/=/, "operator"],
    [/[[\]{},.]/, "punctuation"],
    // Whatever the key rule above scanned and rejected, so it is not scanned again.
    [/[\w-]+/, "text"],
  ],
  '"""': TOML_DOUBLE.inside,
  "'''": TOML_SINGLE.inside,
})

// A Dockerfile's instruction is the first word of a line; a comment is a whole line.
const DOCKER_INSTRUCTIONS = set("FROM RUN CMD COPY ADD ENV ARG WORKDIR EXPOSE ENTRYPOINT USER LABEL VOLUME HEALTHCHECK SHELL ONBUILD STOPSIGNAL MAINTAINER")
const dockerfile = compile({
  "": [
    [/\s+/, "text"],
    [/#(?<=^\s*#).*/, "comment"],
    [/[A-Za-z]+(?=\s|$)(?<=^\s*[A-Za-z]+)/, (word) => DOCKER_INSTRUCTIONS.has(word.toUpperCase()) ? "keyword" : "text"],
    [/(?:AS|as)(?=\s|$)(?<=^\s*(?:FROM|from)\s.*)/, "keyword"],
    [quoted('"'), "string"],
    [quoted("'"), "string"],
    [/\$(?:\{[^}]*\}?|[A-Za-z_]\w*)/, "variable"],
    [/(?<!\S)--?[A-Za-z][\w-]*/, "attribute"],
    [/(?<!\S)[A-Za-z_]\w*(?==)/, "variable"],
    [/\\(?=\s*$)/, "operator"],
    [/&&|\|\||[|;<>=]/, "operator"],
    [/[[\],]/, "punctuation"],
    [/(?<![\w.-])\d+(?![\w.-])/, "number"],
    [/[^\s$'"\\=[\],&|;<>]+/, "text"],
  ],
})

const sql = compile({
  "": [
    [/\s+/, "text"],
    [/--.*/, "comment"],
    ...BLOCK_COMMENT.rules,
    [/'[^']*(?:''[^']*)*'?/, "string"],
    [/"[^"]*"?|`[^`]*`?/, "property"],
    [NUMBER, "number"],
    [/::/, "operator"],
    [/[@$][\w$]+|:[A-Za-z_]\w*/, "variable"],
    [/[A-Za-z_][\w$]*/, words({
      caseless: true,
      keywords: "select from where and or not insert into values update set delete create table drop alter add column index view as join inner left right full outer cross on group by order having limit offset union all distinct case when then else end is like ilike in between exists primary key foreign references default unique check constraint if begin commit rollback transaction with recursive returning asc desc database schema grant revoke trigger procedure function return returns declare cascade natural using over partition window fetch next rows only top replace temporary temp language",
      constants: "null true false",
      types: "int integer smallint bigint tinyint serial bigserial decimal numeric real float double precision char varchar text nchar nvarchar clob blob boolean bool date time timestamp timestamptz interval json jsonb uuid bytea",
    })],
    [OPERATOR, "operator"],
    [PUNCTUATION, "punctuation"],
  ],
  "/*": BLOCK_COMMENT.inside,
})

const ruby = compile({
  "": [
    [/^=begin(?!\w).*/, "comment", "=begin"],
    [/\s+/, "text"],
    [/#.*/, "comment"],
    [quoted('"'), "string"],
    [quoted("'"), "string"],
    [/`[^`]*`?/, "string"],
    [/(?<![\w:]):(?:[A-Za-z_]\w*[?!=]?|"[^"]*"?)/, "constant"],
    [/[A-Za-z_]\w*:(?!:)/, "property"],
    [/@@?[A-Za-z_]\w*|\$(?:[A-Za-z_]\w*|\d+|[^\s\w])/, "variable"],
    [/(?<=\bdef\s+(?:self\.)?)(?!self\.)[A-Za-z_]\w*[?!=]?/, "function"],
    [NUMBER, "number"],
    [/[A-Za-z_]\w*(?:[?!](?![=~]))?/, words({
      keywords: "alias and begin break case class def defined? do else elsif end ensure for if in module next not or redo rescue retry return super then undef unless until when while yield require require_relative include extend attr_accessor attr_reader attr_writer private protected public raise",
      constants: "true false nil self __FILE__ __LINE__ __dir__",
    })],
    [OPERATOR, "operator"],
    [PUNCTUATION, "punctuation"],
  ],
  "=begin": [[/^=end(?!\w).*/, "comment", ""], [/.+/, "comment"]],
})

const LANGUAGES = new Map(Object.entries({
  javascript: cFamily({ keywords: JS_KEYWORDS, constants: JS_CONSTANTS, identifier: /[A-Za-z_$][\w$]*/ }, JS_EXTRA, { "`": TEMPLATE.inside }),
  typescript: cFamily({
    keywords: `${JS_KEYWORDS} interface type enum implements declare namespace module abstract private protected public readonly keyof infer is asserts satisfies override unique`,
    constants: JS_CONSTANTS,
    types: "string number boolean any unknown never void object symbol bigint",
    identifier: /[A-Za-z_$][\w$]*/,
  }, JS_EXTRA, { "`": TEMPLATE.inside }),
  go: cFamily({
    keywords: "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var",
    constants: "true false nil iota",
    types: "bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any comparable",
  }, [[quoted('"'), "string"], [quoted("'"), "string"], ...GO_RAW.rules], { "`": GO_RAW.inside }),
  rust: cFamily({
    keywords: "as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return static struct super trait type union unsafe use where while yield macro_rules",
    constants: "true false self",
    types: "i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 bool char str Self",
  }, [
    [/#!?\[[^\]]*\]?/, "attribute"],
    [/b?r#+".*?"#+|b?r"[^"]*"?/, "string"],
    [quoted('"'), "string"],
    [/'(?:[\uD800-\uDBFF][\uDC00-\uDFFF]|[^'\\]|\\(?:u\{[\da-fA-F]{1,6}\}|x[\da-fA-F]{2}|.))'/, "string"],
    [/'[A-Za-z_]\w*/, "type"],
    [/[A-Za-z_]\w*!(?!=)/, "function"],
    [/(?<=\bfn\s+)[A-Za-z_]\w*/, "function"],
  ]),
  c: cFamily({
    keywords: "auto break case const continue default do else enum extern for goto if inline register restrict return sizeof static struct switch typedef union volatile while class namespace template typename public private protected virtual override final new delete throw try catch using operator friend constexpr consteval constinit noexcept explicit mutable static_cast dynamic_cast reinterpret_cast const_cast decltype concept requires co_await co_return co_yield alignas alignof thread_local static_assert _Atomic _Bool _Generic _Noreturn",
    constants: "true false NULL nullptr this",
    types: "int char float double void long short signed unsigned bool size_t ssize_t ptrdiff_t intptr_t uintptr_t int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t wchar_t char8_t char16_t char32_t",
  }, [
    [quoted('"'), "string"],
    [quoted("'"), "string"],
    [/#[ \t]*[A-Za-z_]\w*/, "keyword"],
    [/<(?<=#[ \t]*include[ \t]*<)[^>]*>?/, "string"],
  ]),
  java: cFamily({
    keywords: "abstract assert break case catch class const continue default do else enum extends final finally for goto if implements import instanceof interface native new package private protected public return static strictfp super switch synchronized throw throws transient try volatile while var record yield sealed permits",
    constants: "true false null this",
    types: "boolean byte char short int long float double void",
    identifier: /[A-Za-z_$][\w$]*/,
  }, [...JAVA_BLOCK.rules, [quoted('"'), "string"], [quoted("'"), "string"], [/@[A-Za-z_$][\w$.]*/, "attribute"]], { '"""': JAVA_BLOCK.inside }),
  python,
  shell,
  json,
  markdown,
  css,
  html,
  yaml,
  toml,
  dockerfile,
  sql,
  ruby,
}))
