import { test } from "node:test"
import assert from "node:assert/strict"
import { languageOf, tokenizeLine, KINDS, LONG_LINE } from "../src/ui/syntax.js"

// A line's colored pieces: [text, kind] for every token that is not plain text.
const kindsOf = (line, language, state = "") => tokenizeLine(line, language, state).tokens.filter((token) => token.kind !== "text").map((token) => [line.slice(token.start, token.end), token.kind])
// Lines tokenized in order, each starting in the state the one above ended in.
const tokenizeAll = (lines, language) => lines.reduce((results, line) => [...results, { line, ...tokenizeLine(line, language, results.at(-1)?.state ?? "") }], [])
const kindsOfAll = (lines, language) => tokenizeAll(lines, language).map((result) => result.tokens.filter((token) => token.kind !== "text").map((token) => [result.line.slice(token.start, token.end), token.kind]))
const statesOf = (lines, language) => tokenizeAll(lines, language).map((result) => result.state)

const LANGUAGES = ["javascript", "typescript", "json", "python", "go", "rust", "shell", "markdown", "css", "html", "yaml", "toml", "c", "java", "dockerfile", "sql", "ruby"]

// Why a line's tokens are wrong, or undefined: they must run back to back over the whole line,
// each non-empty and of a known kind, and the state must be a string.
function problemOf(line, result) {
  if (typeof result.state !== "string") return `the state ${String(result.state)} is not a string`
  const end = result.tokens.reduce((at, token) => at === token.start && token.end > token.start && KINDS.includes(token.kind) ? token.end : -1, 0)
  return end === line.length ? undefined : `tokens do not cover the line: ${JSON.stringify(result.tokens)}`
}

test("languages by extension or whole name, case-insensitive, and plain text otherwise", () => {
  const expected = {
    javascript: ["a.js", "a.mjs", "a.cjs", "App.JSX"], typescript: ["a.ts", "a.mts", "a.cts", "View.tsx", "types.d.ts"],
    json: ["package.json", "a.jsonc", "a.json5", ".babelrc", ".eslintrc"], python: ["a.py", "a.pyi"], go: ["main.go"], rust: ["lib.rs"],
    shell: ["a.sh", "a.bash", "a.zsh", "a.fish", "a.ksh", ".bashrc", ".zshrc", ".profile"], markdown: ["README.md", "a.mdx", "a.markdown"],
    css: ["a.css", "a.scss", "a.less"], html: ["index.html", "a.htm", "a.xml", "icon.svg", "App.vue"], yaml: ["a.yml", "ci.YAML"],
    toml: ["Cargo.toml", "Cargo.lock"], c: ["a.c", "a.h", "a.cc", "a.cpp", "a.hpp", "a.cxx"], java: ["Main.java"],
    dockerfile: ["Dockerfile", "dockerfile", "Dockerfile.dev", "app.dockerfile", "Containerfile"], sql: ["schema.sql"], ruby: ["a.rb", "Gemfile", "Rakefile"],
  }
  Object.entries(expected).forEach((entry) => entry[1].forEach((name) => assert.equal(languageOf(name), entry[0], name)))
  assert.equal(languageOf("src/ui/syntax.JS"), "javascript", "only the last path segment counts")
  assert.equal(languageOf("C:\\work\\main.go"), "go")
  assert.equal(languageOf(".config/dir.d/notes"), "", "a dot in a folder is not an extension")
  for (const name of ["notes.txt", "LICENSE", "Makefile", "go", "json", ".js", "archive.weird", "constructor", "__proto__", "a.constructor", "", undefined]) assert.equal(languageOf(name), "", String(name))
})

test("plain text is one text token, and an empty line has none", () => {
  for (const language of ["", "brainfuck", "constructor"]) {
    assert.deepEqual(tokenizeLine("const x = 'y' // z", language), { tokens: [{ start: 0, end: 18, kind: "text" }], state: "" })
    assert.deepEqual(tokenizeLine("", language, "/*"), { tokens: [], state: "" })
  }
  assert.deepEqual(tokenizeLine("", "javascript"), { tokens: [], state: "" })
  assert.equal(LONG_LINE, 5000)
  assert.deepEqual(KINDS, ["text", "keyword", "string", "number", "comment", "function", "type", "constant", "operator", "punctuation", "property", "tag", "attribute", "variable", "heading", "emphasis", "strong", "code", "link", "quote"])
})

test("JavaScript: keywords, strings, numbers, comments, calls, members, types and constants", () => {
  assert.deepEqual(kindsOf(`const x = foo(1.5e3, "a\\"b", 'c') // hi`, "javascript"), [["const", "keyword"], ["=", "operator"], ["foo", "function"], ["(", "punctuation"], ["1.5e3", "number"],
    [",", "punctuation"], [`"a\\"b"`, "string"], [",", "punctuation"], ["'c'", "string"], [")", "punctuation"], ["// hi", "comment"]])
  assert.deepEqual(kindsOf("obj.prop.call(this, 0xFFn, 0b1010, 1_000, .5)", "javascript"), [[".", "punctuation"], ["prop", "property"], [".", "punctuation"], ["call", "function"], ["(", "punctuation"],
    ["this", "constant"], [",", "punctuation"], ["0xFFn", "number"], [",", "punctuation"], ["0b1010", "number"], [",", "punctuation"], ["1_000", "number"], [",", "punctuation"], [".5", "number"], [")", "punctuation"]])
  assert.deepEqual(kindsOf("class Foo extends Bar { static MAX = null }", "javascript"), [["class", "keyword"], ["Foo", "type"], ["extends", "keyword"], ["Bar", "type"], ["{", "punctuation"],
    ["static", "keyword"], ["MAX", "constant"], ["=", "operator"], ["null", "constant"], ["}", "punctuation"]])
  assert.deepEqual(kindsOf("map.set(k, undefined); promise.catch (e)", "javascript"), [[".", "punctuation"], ["set", "function"], ["(", "punctuation"], [",", "punctuation"], ["undefined", "constant"],
    [");", "punctuation"], [".", "punctuation"], ["catch", "function"], ["(", "punctuation"], [")", "punctuation"]], "a member is never a keyword")
  assert.deepEqual(kindsOf("@decorator #secret = a /*c*/ ?? b", "javascript"), [["@decorator", "attribute"], ["#secret", "property"], ["=", "operator"], ["/*c*/", "comment"], ["??", "operator"]])
  assert.deepEqual(kindsOf("#!/usr/bin/env node", "javascript"), [["#!/usr/bin/env node", "comment"]])
})

test("JavaScript: a regular expression only where a value starts, never a division", () => {
  assert.deepEqual(kindsOf("if (/^a[/]b/i.test(s)) x = y / 2 / z", "javascript"), [["if", "keyword"], ["(", "punctuation"], ["/^a[/]b/i", "string"], [".", "punctuation"], ["test", "function"],
    ["(", "punctuation"], ["))", "punctuation"], ["=", "operator"], ["/", "operator"], ["2", "number"], ["/", "operator"]])
  assert.deepEqual(kindsOf("const quote = /['\"]/g; return 'x'", "javascript"), [["const", "keyword"], ["=", "operator"], [`/['"]/g`, "string"], [";", "punctuation"], ["return", "keyword"], ["'x'", "string"]],
    "the quotes in a regular expression open no string")
  assert.deepEqual(kindsOf("total = (a + b) / count / 2", "javascript").filter((pair) => pair[1] === "string"), [])
  assert.deepEqual(kindsOf("x = a / (b /", "javascript").filter((pair) => pair[1] === "string"), [], "an unclosed one is not a regular expression")
})

test("TypeScript adds its keywords and primitive types", () => {
  assert.deepEqual(kindsOf("export interface A<T> { x: string; f(n: number): void }", "typescript"), [["export", "keyword"], ["interface", "keyword"], ["A", "type"], ["<", "operator"], ["T", "type"], [">", "operator"],
    ["{", "punctuation"], [":", "operator"], ["string", "type"], [";", "punctuation"], ["f", "function"], ["(", "punctuation"], [":", "operator"], ["number", "type"], [")", "punctuation"], [":", "operator"],
    ["void", "keyword"], ["}", "punctuation"]])
  assert.deepEqual(kindsOf("type B = keyof A | undefined", "typescript"), [["type", "keyword"], ["B", "type"], ["=", "operator"], ["keyof", "keyword"], ["A", "type"], ["|", "operator"], ["undefined", "constant"]])
  assert.deepEqual(kindsOf("let type = 1", "javascript"), [["let", "keyword"], ["=", "operator"], ["1", "number"]], "type is a keyword only in TypeScript")
})

test("Go, Rust, C and Java", () => {
  assert.deepEqual(kindsOf("func (r *T) Name(x int) error { return fmt.Errorf(\"e\", 'c', nil) }", "go"), [["func", "keyword"], ["(", "punctuation"], ["*", "operator"], ["T", "type"], [")", "punctuation"],
    ["Name", "function"], ["(", "punctuation"], ["int", "type"], [")", "punctuation"], ["error", "type"], ["{", "punctuation"], ["return", "keyword"], [".", "punctuation"], ["Errorf", "function"],
    ["(", "punctuation"], ["\"e\"", "string"], [",", "punctuation"], ["'c'", "string"], [",", "punctuation"], ["nil", "constant"], [")", "punctuation"], ["}", "punctuation"]])
  assert.deepEqual(kindsOf("#[derive(Debug)]", "rust"), [["#[derive(Debug)]", "attribute"]])
  assert.deepEqual(kindsOf("fn f<'a>(x: &'a str) -> u8 { let c = '\\n'; println!(\"{}\", r#\"raw\"#); Self::new(1u8) }", "rust"), [["fn", "keyword"], ["f", "function"], ["<", "operator"], ["'a", "type"],
    [">", "operator"], ["(", "punctuation"], [":", "operator"], ["&", "operator"], ["'a", "type"], ["str", "type"], [")", "punctuation"], ["->", "operator"], ["u8", "type"], ["{", "punctuation"],
    ["let", "keyword"], ["=", "operator"], ["'\\n'", "string"], [";", "punctuation"], ["println!", "function"], ["(", "punctuation"], ["\"{}\"", "string"], [",", "punctuation"],
    ["r#\"raw\"#", "string"], [");", "punctuation"], ["Self", "type"], ["::", "operator"], ["new", "function"], ["(", "punctuation"], ["1u8", "number"], [")", "punctuation"], ["}", "punctuation"]])
  assert.deepEqual(kindsOf("#include <stdio.h>", "c"), [["#include", "keyword"], ["<stdio.h>", "string"]])
  assert.deepEqual(kindsOf("static size_t n = sizeof(int) ? 1.0f : NULL; // c", "c"), [["static", "keyword"], ["size_t", "type"], ["=", "operator"], ["sizeof", "keyword"], ["(", "punctuation"], ["int", "type"],
    [")", "punctuation"], ["?", "operator"], ["1.0f", "number"], [":", "operator"], ["NULL", "constant"], [";", "punctuation"], ["// c", "comment"]])
  assert.deepEqual(kindsOf("@Override public void run() { System.out.println(\"hi\"); }", "java"), [["@Override", "attribute"], ["public", "keyword"], ["void", "type"], ["run", "function"], ["()", "punctuation"],
    ["{", "punctuation"], ["System", "type"], [".", "punctuation"], ["out", "property"], [".", "punctuation"], ["println", "function"], ["(", "punctuation"], ["\"hi\"", "string"], [");", "punctuation"], ["}", "punctuation"]])
})

test("Python: prefixed strings, decorators, definitions and constants", () => {
  assert.deepEqual(kindsOf("@app.route(\"/x\")", "python"), [["@app.route", "attribute"], ["(", "punctuation"], ["\"/x\"", "string"], [")", "punctuation"]])
  assert.deepEqual(kindsOf("async def handler(self, n=0x1F) -> None:", "python"), [["async", "keyword"], ["def", "keyword"], ["handler", "function"], ["(", "punctuation"], ["self", "constant"], [",", "punctuation"],
    ["=", "operator"], ["0x1F", "number"], [")", "punctuation"], ["->", "operator"], ["None", "constant"], [":", "operator"]])
  assert.deepEqual(kindsOf("s = rb\"a\\\"b\" + f'{n}' + Rb'x' # note", "python"), [["=", "operator"], ["rb\"a\\\"b\"", "string"], ["+", "operator"], ["f'{n}'", "string"], ["+", "operator"], ["Rb'x'", "string"], ["# note", "comment"]])
  assert.deepEqual(kindsOf("class Point(Base): x = True if a else 1j", "python"), [["class", "keyword"], ["Point", "type"], ["(", "punctuation"], ["Base", "type"], [")", "punctuation"], [":", "operator"],
    ["=", "operator"], ["True", "constant"], ["if", "keyword"], ["else", "keyword"], ["1j", "number"]])
  assert.deepEqual(kindsOf("x = a @ b  # matrix product, not a decorator", "python").map((pair) => pair[1]), ["operator", "operator", "comment"])
})

test("shell: comments only at a word's start, quoted strings with variables, keywords and operators", () => {
  assert.deepEqual(kindsOf("export PATH=\"$HOME/bin:${PATH}\" # comment", "shell"), [["export", "keyword"], ["PATH", "variable"], ["=", "operator"], ["\"", "string"], ["$HOME", "variable"], ["/bin:", "string"],
    ["${PATH}", "variable"], ["\"", "string"], ["# comment", "comment"]])
  assert.deepEqual(kindsOf("if [ -f \"$1\" ] && grep a#b x; then echo 'no $x' 2>&1 | cat; fi", "shell"), [["if", "keyword"], ["[", "punctuation"], ["\"", "string"], ["$1", "variable"], ["\"", "string"],
    ["]", "punctuation"], ["&&", "operator"], [";", "operator"], ["then", "keyword"], ["'no $x'", "string"], ["2", "number"], [">&", "operator"], ["1", "number"], ["|", "operator"], [";", "operator"], ["fi", "keyword"]])
  assert.deepEqual(kindsOf("main() { local n=$1; echo \"a \\\" b\"; }", "shell"), [["main", "function"], ["()", "punctuation"], ["{", "punctuation"], ["local", "keyword"], ["n", "variable"], ["=", "operator"],
    ["$1", "variable"], [";", "operator"], ["\"a \\\" b\"", "string"], [";", "operator"], ["}", "punctuation"]])
  assert.deepEqual(kindsOf("#!/bin/bash", "shell"), [["#!/bin/bash", "comment"]])
})

test("JSON: keys are properties, other strings strings, and JSONC comments", () => {
  assert.deepEqual(kindsOf("{\"name\": \"x\", \"n\": -1.5e3, \"ok\": true, \"nil\": null} // c", "json"), [["{", "punctuation"], ["\"name\"", "property"], [":", "punctuation"], ["\"x\"", "string"], [",", "punctuation"],
    ["\"n\"", "property"], [":", "punctuation"], ["-1.5e3", "number"], [",", "punctuation"], ["\"ok\"", "property"], [":", "punctuation"], ["true", "constant"], [",", "punctuation"],
    ["\"nil\"", "property"], [":", "punctuation"], ["null", "constant"], ["}", "punctuation"], ["// c", "comment"]])
  assert.deepEqual(kindsOf("[\"a\\\":\" , 1] /* x */ {key: 'v'}", "json"), [["[", "punctuation"], ["\"a\\\":\"", "string"], [",", "punctuation"], ["1", "number"], ["]", "punctuation"], ["/* x */", "comment"],
    ["{", "punctuation"], ["key", "property"], [":", "punctuation"], ["'v'", "string"], ["}", "punctuation"]], "a colon inside a string makes no key")
})

test("Markdown: headings, emphasis, code, links, quotes, lists and rules", () => {
  assert.deepEqual(kindsOf("## Title *here*", "markdown"), [["## Title *here*", "heading"]])
  assert.deepEqual(kindsOf("#hashtag", "markdown"), [], "a heading needs a space after its hashes")
  assert.deepEqual(kindsOf("Some **bold** and __strong__, *em* and _em_, `code` and ``a ` b``, ~~gone~~", "markdown"), [["**bold**", "strong"], ["__strong__", "strong"], ["*em*", "emphasis"],
    ["_em_", "emphasis"], ["`code`", "code"], ["``a ` b``", "code"], ["~~gone~~", "emphasis"]])
  assert.deepEqual(kindsOf("See [the docs](http://x.y \"t\"), ![img](a.png), [ref][1], <https://a.b> and https://ex.com/a.", "markdown"), [["[the docs](http://x.y \"t\")", "link"], ["![img](a.png)", "link"],
    ["[ref][1]", "link"], ["<https://a.b>", "link"], ["https://ex.com/a", "link"]])
  assert.deepEqual(kindsOf("snake_case_word and 2 * 3 * 4 and \\*escaped\\*", "markdown"), [], "no emphasis inside words, around spaces or escaped")
  assert.deepEqual(kindsOf("> quoted *line*", "markdown"), [["> quoted *line*", "quote"]])
  assert.deepEqual(kindsOf("- item *one*", "markdown"), [["-", "punctuation"], ["*one*", "emphasis"]])
  assert.deepEqual(kindsOf("  12. nested", "markdown"), [["  12.", "punctuation"]])
  for (const rule of ["---", "***", "* * *", "___"]) assert.deepEqual(kindsOf(rule, "markdown"), [[rule, "punctuation"]], rule)
  assert.deepEqual(kindsOf("| a | b |", "markdown"), [["|", "punctuation"], ["|", "punctuation"], ["|", "punctuation"]])
})

test("CSS: selectors, properties, values, @rules and nesting", () => {
  assert.deepEqual(kindsOf("a:hover > .card, #main::before {", "css"), [["a", "tag"], [":hover", "keyword"], [">", "operator"], [".card", "type"], [",", "punctuation"], ["#main", "attribute"], ["::before", "keyword"], ["{", "punctuation"]])
  assert.deepEqual(kindsOf("  color: #fff; margin:-1.5em 0 !important; background: url(http://x/y.png) rgb(1, 2, 3)", "css", "{"), [["color", "property"], [":", "punctuation"], ["#fff", "number"],
    [";", "punctuation"], ["margin", "property"], [":", "punctuation"], ["-1.5em", "number"], ["0", "number"], ["!important", "keyword"], [";", "punctuation"], ["background", "property"], [":", "punctuation"],
    ["url", "function"], ["(", "punctuation"], ["http://x/y.png", "string"], [")", "punctuation"], ["rgb", "function"], ["(", "punctuation"], ["1", "number"], [",", "punctuation"], ["2", "number"],
    [",", "punctuation"], ["3", "number"], [")", "punctuation"]])
  assert.deepEqual(kindsOfAll(["@media (max-width: 600px) {", "  a:hover, p::after { color: red }", "  &:not(.x) { $gap: 2px }", "}", "b { x: 1 }"], "css"), [
    [["@media", "keyword"], ["(", "punctuation"], ["max-width", "property"], [":", "punctuation"], ["600px", "number"], [")", "punctuation"], ["{", "punctuation"]],
    [["a", "tag"], [":hover", "keyword"], [",", "punctuation"], ["p", "tag"], ["::after", "keyword"], ["{", "punctuation"], ["color", "property"], [":", "punctuation"], ["}", "punctuation"]],
    [["&", "operator"], [":not", "keyword"], ["(", "punctuation"], [".x", "type"], [")", "punctuation"], ["{", "punctuation"], ["$gap", "variable"], [":", "punctuation"], ["2px", "number"], ["}", "punctuation"]],
    [["}", "punctuation"]],
    [["b", "tag"], ["{", "punctuation"], ["x", "property"], [":", "punctuation"], ["1", "number"], ["}", "punctuation"]],
  ], "selectors inside a block are told from declarations")
  assert.deepEqual(statesOf(["a {", "}", "}", "x"], "css").map((state) => state === ""), [false, true, true, true], "a stray closing brace stays at the top level")
})

test("HTML: tags, attributes, entities, doctype, and script contents as text", () => {
  assert.deepEqual(kindsOf("<!DOCTYPE html>", "html"), [["<!DOCTYPE html>", "keyword"]])
  assert.deepEqual(kindsOf("<div class=\"a\" data-x=1 hidden>Tom &amp; Jerry<br/></div>", "html"), [["<", "punctuation"], ["div", "tag"], ["class", "attribute"], ["=", "operator"], ["\"a\"", "string"],
    ["data-x", "attribute"], ["=", "operator"], ["1", "string"], ["hidden", "attribute"], [">", "punctuation"], ["&amp;", "constant"], ["<", "punctuation"], ["br", "tag"], ["/></", "punctuation"],
    ["div", "tag"], [">", "punctuation"]])
  assert.deepEqual(kindsOfAll(["<script type=\"module\">if (a <b) { x() }", "let y = a<c", "</script><p>"], "html"), [
    [["<", "punctuation"], ["script", "tag"], ["type", "attribute"], ["=", "operator"], ["\"module\"", "string"], [">", "punctuation"]],
    [],
    [["</", "punctuation"], ["script", "tag"], ["><", "punctuation"], ["p", "tag"], [">", "punctuation"]],
  ], "a < in a script opens no tag")
  assert.deepEqual(kindsOf("<?xml version=\"1.0\"?><svg:rect x='1'/>", "html"), [["<?xml version=\"1.0\"?>", "keyword"], ["<", "punctuation"], ["svg:rect", "tag"], ["x", "attribute"], ["=", "operator"], ["'1'", "string"], ["/>", "punctuation"]])
})

test("YAML: keys, scalars, comments, anchors, tags and document markers", () => {
  assert.deepEqual(kindsOfAll(["---", "name: my-app # trailing", "version: 1.2.3", "port: 8080", "enabled: yes", "none: ~", "list:", "  - item", "  - key: \"q\"", "    other: 'it''s'",
    "  - &anchor {a: 1, b: [x, y]}", "ref: *anchor", "tag: !!str 123", "url: http://x.com/a#b", "\"quoted key\": v", "run: |", "..."], "yaml"), [
    [["---", "punctuation"]],
    [["name", "property"], [":", "punctuation"], ["# trailing", "comment"]],
    [["version", "property"], [":", "punctuation"]],
    [["port", "property"], [":", "punctuation"], ["8080", "number"]],
    [["enabled", "property"], [":", "punctuation"], ["yes", "constant"]],
    [["none", "property"], [":", "punctuation"], ["~", "constant"]],
    [["list", "property"], [":", "punctuation"]],
    [["-", "punctuation"]],
    [["-", "punctuation"], ["key", "property"], [":", "punctuation"], ["\"q\"", "string"]],
    [["other", "property"], [":", "punctuation"], ["'it''s'", "string"]],
    [["-", "punctuation"], ["&anchor", "variable"], ["{", "punctuation"], ["a", "property"], [":", "punctuation"], ["1", "number"], [",", "punctuation"], ["b", "property"], [":", "punctuation"],
      ["[", "punctuation"], [",", "punctuation"], ["]}", "punctuation"]],
    [["ref", "property"], [":", "punctuation"], ["*anchor", "variable"]],
    [["tag", "property"], [":", "punctuation"], ["!!str", "attribute"], ["123", "number"]],
    [["url", "property"], [":", "punctuation"]],
    [["\"quoted key\"", "property"], [":", "punctuation"]],
    [["run", "property"], [":", "punctuation"], ["|", "operator"]],
    [["...", "punctuation"]],
  ])
})

test("TOML, Dockerfile, SQL and Ruby", () => {
  assert.deepEqual(kindsOfAll(["[package]", "name = \"x\" # c", "[[bin]]", "d = 1979-05-27T07:32:00Z", "a.\"b c\" = { x = -1_000.5e3, y = [inf, true] }"], "toml"), [
    [["[package]", "heading"]],
    [["name", "property"], ["=", "operator"], ["\"x\"", "string"], ["# c", "comment"]],
    [["[[bin]]", "heading"]],
    [["d", "property"], ["=", "operator"], ["1979-05-27T07:32:00Z", "number"]],
    [["a", "property"], [".", "punctuation"], ["\"b c\"", "property"], ["=", "operator"], ["{", "punctuation"], ["x", "property"], ["=", "operator"], ["-1_000.5e3", "number"], [",", "punctuation"],
      ["y", "property"], ["=", "operator"], ["[", "punctuation"], ["inf", "number"], [",", "punctuation"], ["true", "constant"], ["]", "punctuation"], ["}", "punctuation"]],
  ])
  assert.deepEqual(kindsOfAll(["# syntax=docker/dockerfile:1", "FROM node:22 AS build", "RUN apt-get install -y curl && \\", "    echo run", "ENV NODE_ENV=production PORT=${PORT}", "EXPOSE 8080/tcp", "CMD [\"node\", \"a.js\"]"], "dockerfile"), [
    [["# syntax=docker/dockerfile:1", "comment"]],
    [["FROM", "keyword"], ["AS", "keyword"]],
    [["RUN", "keyword"], ["-y", "attribute"], ["&&", "operator"], ["\\", "operator"]],
    [],
    [["ENV", "keyword"], ["NODE_ENV", "variable"], ["=", "operator"], ["PORT", "variable"], ["=", "operator"], ["${PORT}", "variable"]],
    [["EXPOSE", "keyword"], ["8080", "number"]],
    [["CMD", "keyword"], ["[", "punctuation"], ["\"node\"", "string"], [",", "punctuation"], ["\"a.js\"", "string"], ["]", "punctuation"]],
  ], "a word that is no instruction, or not first, stays text")
  assert.deepEqual(kindsOf("SELECT u.id, count(*) AS n FROM users u WHERE u.name = 'it''s' AND x::int > 1.5 -- c", "sql"), [["SELECT", "keyword"], [".", "punctuation"], ["id", "property"], [",", "punctuation"],
    ["count", "function"], ["(", "punctuation"], ["*", "operator"], [")", "punctuation"], ["AS", "keyword"], ["FROM", "keyword"], ["WHERE", "keyword"], [".", "punctuation"], ["name", "property"],
    ["=", "operator"], ["'it''s'", "string"], ["AND", "keyword"], ["::", "operator"], ["int", "type"], [">", "operator"], ["1.5", "number"], ["-- c", "comment"]])
  assert.deepEqual(kindsOf("insert into \"T\" values (NULL, True, :param, @v)", "sql"), [["insert", "keyword"], ["into", "keyword"], ["\"T\"", "property"], ["values", "keyword"], ["(", "punctuation"], ["NULL", "constant"],
    [",", "punctuation"], ["True", "constant"], [",", "punctuation"], [":param", "variable"], [",", "punctuation"], ["@v", "variable"], [")", "punctuation"]], "SQL words are caseless")
  assert.deepEqual(kindsOf("def self.call?(x, key: 1) = @count += $stdout.puts(\"#{x}\", :sym) # c", "ruby"), [["def", "keyword"], ["self", "constant"], [".", "punctuation"], ["call?", "function"], ["(", "punctuation"],
    [",", "punctuation"], ["key:", "property"], ["1", "number"], [")", "punctuation"], ["=", "operator"], ["@count", "variable"], ["+=", "operator"], ["$stdout", "variable"], [".", "punctuation"],
    ["puts", "function"], ["(", "punctuation"], ["\"#{x}\"", "string"], [",", "punctuation"], [":sym", "constant"], [")", "punctuation"], ["# c", "comment"]])
  assert.deepEqual(kindsOf("class Foo < Bar; FOO = nil end", "ruby"), [["class", "keyword"], ["Foo", "type"], ["<", "operator"], ["Bar", "type"], [";", "punctuation"], ["FOO", "constant"], ["=", "operator"], ["nil", "constant"], ["end", "keyword"]])
})

test("escapes inside strings never end them", () => {
  assert.deepEqual(kindsOf("a = \"x\\\"y\" + 'it\\'s' + `t\\`s` + \"\\\\\" + b", "javascript").map((pair) => pair[0]), ["=", "\"x\\\"y\"", "+", "'it\\'s'", "+", "`t\\`s`", "+", "\"\\\\\"", "+"])
  assert.deepEqual(kindsOf("x = 'a\\'b' # c", "python").map((pair) => pair[1]), ["operator", "string", "comment"])
  assert.deepEqual(kindsOf("{\"a\\\"b\": \"c\\\\\"}", "json").map((pair) => pair[1]), ["punctuation", "property", "punctuation", "string", "punctuation"])
  assert.deepEqual(kindsOf("s := \"a\\\"b\" // c", "go").map((pair) => pair[1]), ["operator", "string", "comment"])
  assert.deepEqual(kindsOf("let a = \"x\\", "javascript").at(-1), ["\"x\\", "string"], "an unclosed string with a final backslash runs to the end")
})

test("a block comment over three lines, then code", () => {
  const lines = ["let a = 1 /* start", "  middle 'not a string' // nor this", "  end */ const b = 2"]
  assert.deepEqual(kindsOfAll(lines, "javascript"), [
    [["let", "keyword"], ["=", "operator"], ["1", "number"], ["/* start", "comment"]],
    [["  middle 'not a string' // nor this", "comment"]],
    [["  end */", "comment"], ["const", "keyword"], ["=", "operator"], ["2", "number"]],
  ])
  const states = statesOf(lines, "javascript")
  assert.notEqual(states[0], "")
  assert.equal(states[1], states[0])
  assert.equal(states[2], "")
  for (const language of ["typescript", "go", "rust", "c", "java", "css", "sql"]) assert.equal(statesOf(lines, language)[2], "", language)
  assert.equal(tokenizeLine("", "javascript", states[0]).state, states[0], "an empty line keeps the state")
})

test("multi-line strings: template literals, Python and Java triple quotes, Go raw strings, shell quotes", () => {
  assert.deepEqual(kindsOfAll(["const s = `one ${x}", "two \\` still", "three` + 1"], "javascript"), [
    [["const", "keyword"], ["=", "operator"], ["`one ${x}", "string"]], [["two \\` still", "string"]], [["three`", "string"], ["+", "operator"], ["1", "number"]]])
  assert.deepEqual(kindsOfAll(["x = \"\"\"first", "it's \"quoted\" ''' here", "last\"\"\" + y"], "python"), [
    [["=", "operator"], ["\"\"\"first", "string"]], [["it's \"quoted\" ''' here", "string"]], [["last\"\"\"", "string"], ["+", "operator"]]])
  const single = statesOf(["a = r'''", "not \"\"\" closed", "'''"], "python")
  assert.equal(single[1], single[0], "''' and \"\"\" are different states")
  assert.equal(single[2], "")
  assert.deepEqual(kindsOfAll(["s := `line one", "\"not\" // a comment", "end` + x"], "go"), [
    [[":=", "operator"], ["`line one", "string"]], [["\"not\" // a comment", "string"]], [["end`", "string"], ["+", "operator"]]])
  assert.deepEqual(kindsOfAll(["String s = \"\"\"", "  text \"\" here", "  \"\"\";"], "java"), [
    [["String", "type"], ["=", "operator"], ["\"\"\"", "string"]], [["  text \"\" here", "string"]], [["  \"\"\"", "string"], [";", "punctuation"]]])
  assert.deepEqual(kindsOfAll(["echo \"multi", " line $n\"; ls", "echo 'a", "b' # c"], "shell"), [
    [["\"multi", "string"]], [[" line ", "string"], ["$n", "variable"], ["\"", "string"], [";", "operator"]], [["'a", "string"]], [["b'", "string"], ["# c", "comment"]]])
  assert.deepEqual(kindsOfAll(["s = \"\"\"", "multi = 1", "\"\"\""], "toml"), [[["s", "property"], ["=", "operator"], ["\"\"\"", "string"]], [["multi = 1", "string"]], [["\"\"\"", "string"]]])
})

test("a Markdown fence holds code until its own marker closes it", () => {
  const lines = ["Text", "```js", "const x = 1 // **not bold**", "", "~~~", "# not a heading", "```", "# After"]
  assert.deepEqual(kindsOfAll(lines, "markdown"), [
    [], [["```js", "code"]], [["const x = 1 // **not bold**", "code"]], [], [["~~~", "code"]], [["# not a heading", "code"]], [["```", "code"]], [["# After", "heading"]]])
  const states = statesOf(lines, "markdown")
  assert.ok(states.slice(1, 6).every((state) => state !== "" && state === states[1]), "a ~~~ line does not close a ``` fence")
  assert.deepEqual(states.slice(6), ["", ""])
  assert.equal(statesOf(["~~~", "```", "~~~"], "markdown")[2], "")
})

test("HTML and CSS comments, tags over lines, Ruby =begin and JSONC comments", () => {
  assert.deepEqual(kindsOfAll(["<p>a</p><!-- one", "<b>not a tag</b>", "end --><i>x</i>"], "html"), [
    [["<", "punctuation"], ["p", "tag"], [">", "punctuation"], ["</", "punctuation"], ["p", "tag"], [">", "punctuation"], ["<!-- one", "comment"]],
    [["<b>not a tag</b>", "comment"]],
    [["end -->", "comment"], ["<", "punctuation"], ["i", "tag"], [">", "punctuation"], ["</", "punctuation"], ["i", "tag"], [">", "punctuation"]]])
  assert.deepEqual(kindsOfAll(["<a href=\"x\"", "   class=\"y\">text</a>"], "html"), [
    [["<", "punctuation"], ["a", "tag"], ["href", "attribute"], ["=", "operator"], ["\"x\"", "string"]],
    [["class", "attribute"], ["=", "operator"], ["\"y\"", "string"], [">", "punctuation"], ["</", "punctuation"], ["a", "tag"], [">", "punctuation"]]])
  assert.deepEqual(kindsOfAll(["a { color: red; /* note", "  still: comment {", "*/ margin: 0 }", "b {}"], "css"), [
    [["a", "tag"], ["{", "punctuation"], ["color", "property"], [":", "punctuation"], [";", "punctuation"], ["/* note", "comment"]],
    [["  still: comment {", "comment"]],
    [["*/", "comment"], ["margin", "property"], [":", "punctuation"], ["0", "number"], ["}", "punctuation"]],
    [["b", "tag"], ["{}", "punctuation"]]], "the comment returns to the block it was in")
  assert.deepEqual(kindsOfAll(["x = 1", "=begin", "def not_code", "=end", "y"], "ruby").map((kinds) => kinds.map((pair) => pair[1])), [["operator", "number"], ["comment"], ["comment"], ["comment"], []])
  assert.deepEqual(kindsOfAll(["{ \"a\": 1, /* note", "\"b\": not a key", "*/ \"c\": true }"], "json"), [
    [["{", "punctuation"], ["\"a\"", "property"], [":", "punctuation"], ["1", "number"], [",", "punctuation"], ["/* note", "comment"]],
    [["\"b\": not a key", "comment"]],
    [["*/", "comment"], ["\"c\"", "property"], [":", "punctuation"], ["true", "constant"], ["}", "punctuation"]]])
})

test("an unknown state counts as the top level", () => {
  for (const language of LANGUAGES) {
    const top = tokenizeLine("a = \"b\" // c", language)
    for (const state of ["__proto__", "constructor", "toString", "no such state", undefined, null, 7]) assert.deepEqual(tokenizeLine("a = \"b\" // c", language, state), top, `${language} from ${String(state)}`)
  }
  assert.equal(tokenizeLine("still here", "markdown", "/*").state, "", "another language's state is unknown here")
})

test("a long line is tokenized up to LONG_LINE; the rest is text and the state at the cut carries on", () => {
  const line = `${" ".repeat(LONG_LINE - 10)}/* open ${"x".repeat(3000)} */ code`
  const result = tokenizeLine(line, "javascript")
  assert.deepEqual(result.tokens.at(-1), { start: LONG_LINE, end: line.length, kind: "text" })
  assert.deepEqual(result.tokens.at(-2), { start: LONG_LINE - 10, end: LONG_LINE, kind: "comment" })
  assert.notEqual(result.state, "", "the comment was still open at the cut")
  assert.deepEqual(kindsOf("still */ x", "javascript", result.state), [["still */", "comment"]])
  assert.equal(tokenizeLine("y".repeat(LONG_LINE + 1), "python").tokens.at(-1).end, LONG_LINE + 1)
})

test("no pattern backtracks over the rest of a long line from each place it could start", () => {
  // A line repeating the start of a construct that never ends: a pattern that scans to the line's end
  // from each start takes 16 times as long for 4 times the line, one that cannot takes 4 times.
  const starts = ["[a](", "![a](", "[a][", "<http:", "<a@", "**a", "*a", "_a ", "__a ", "~~a", "`a", "``a", "\"a", "'a", "/*", "<!--", "<a b=", "${", "(/[", "= /[", "= /a", "#{",
    "\\", "http://a.", "r#\"", "'''", "\"\"\"", "$(", ": '", "a: b", "<a", "</", "{", "[", "(", "a;", "@"]
  const fastest = (line, language) => Math.min(...Array.from({ length: 9 }, () => {
    const started = performance.now()
    tokenizeLine(line, language)
    return performance.now() - started
  }))
  // A busy machine can stall any one measurement: a pattern passes when one of three attempts is quick.
  const measure = (line, language) => {
    const long = fastest(line, language)
    return { long, ratio: long / Math.max(0.05, fastest(line.slice(0, LONG_LINE / 4), language)) }
  }
  for (const language of LANGUAGES) for (const start of starts) {
    const line = start.repeat(Math.ceil(LONG_LINE / start.length)).slice(0, LONG_LINE)
    const tries = []
    while (tries.length < 3 && !tries.some((attempt) => attempt.long < 3 || attempt.ratio < 10)) tries.push(measure(line, language))
    const best = tries.at(-1)
    assert.ok(best.long < 3 || best.ratio < 10, `${language}: ${JSON.stringify(start)} repeated took ${best.long.toFixed(1)} ms, ${best.ratio.toFixed(1)} times a quarter of it`)
  }
})

// Lines that break naive tokenizers: unclosed strings and comments, lone quotes and escapes, a
// backslash at the end, emoji, CJK, tabs, control characters and CRLF remnants.
const TRICKY = [
  "", " ", "\t\t", "\r", "a = 1\r", "\"", "'", "`", "\\", "\"\\", "'abc\\", "\"a\\\"b", "'it\\'s'", "`x\\`y`", "\\\\\\", "x = \"unterminated", "y = 'also",
  "/*", "*/", "/* x */ y", "//", "/*/", "<!--", "-->", "\"\"\"", "'''", "\"\"\"\"", "```", "~~~ js", "${a}", "#", "a#b", "# x", "--", "-- x", "=begin", "=end",
  "😀 emoji \"😀\" '😀' `😀`", "let 名前 = '中文' // 注释", "é = 'é'", "\u00a0\u2028\u2029", "x\u0000y\u0007", "\ud83d", "a\ud83d\ude00b", "\t\tindented\ttabs\t",
  "<a href=\"x", "<div", "</", "/>", "&amp; & &#x1F600;", "<script>if (a < b)", "</script>", "<style>a{}", "<![CDATA[x", "<?xml",
  "key: value # c", "- - item", "{a: [1, *b]}", "[section", "[[x]]", "a = \"\"\"", "FROM x AS y", "RUN a \\",
  "@media (x) {", "}", "}}}}}}", "{{{{{{", "a { b: c; }", "url(http://x//y)", "!important", "a:hover:focus(", "&:not(",
  "#[derive(x", "r#\"raw", "'a", "b'x'", "macro!(", "0x", "1e", "1_000n", ".5", "..", "...rest", "0b", "1.2.3",
  "def f(", "class C:", "@dec", "f\"{x}\"", "rb'\\'", "$", "${", "$(", "$((", "\"$x", "'$x'", "$'x\\'",
  "**", "__init__", "*a*", "_a_", "[x](y", "<http://x", "> q", "1. x", "* * *", "| a |",
  "(/[", "a / b / c", "x = /re/g", "/[/]/", "/\\//", "return /", "x = /[",
  "\"".repeat(7), "'".repeat(7), "`".repeat(7), "/".repeat(9), "*".repeat(9), "<".repeat(9), "\\".repeat(9), "-".repeat(9), "#".repeat(9),
]

test("every language covers every tricky line exactly, from every state it reaches", () => {
  for (const language of ["", "unknown", ...LANGUAGES]) {
    const reached = new Set([""])
    for (const order of [TRICKY, [...TRICKY].reverse()]) {
      order.reduce((state, line) => {
        const result = tokenizeLine(line, language, state)
        assert.equal(problemOf(line, result), undefined, `${language}: ${JSON.stringify(line)} from ${JSON.stringify(state)}`)
        reached.add(result.state)
        return result.state
      }, "")
    }
    for (const state of reached) for (const line of TRICKY) assert.equal(problemOf(line, tokenizeLine(line, language, state)), undefined, `${language}: ${JSON.stringify(line)} from ${JSON.stringify(state)}`)
  }
})

test("random lines of awkward pieces always tokenize to a cover of the line", () => {
  const pieces = ["\"", "'", "`", "\\", "/", "*", "#", "<", ">", "!", "-", "{", "}", "[", "]", "(", ")", ":", "=", "$", "@", "&", ";", ",", ".", "_", "~", "|", "%", "?",
    " ", "\t", "\r", "a", "Z", "0", "x", "😀", "中文", "é", "\u00a0", "--", "/*", "*/", "<!--", "-->", "\"\"\"", "'''", "```", "${", "r#\"", "=begin", "#[", "//", "0x1F",
    "1e-3", "def ", "if ", "- ", "key: ", "<a ", "</", "/>", "<script>", "</script>", "**", "[x](y)", "url(", "&amp;"]
  // A fixed-seed generator, so a failure names the same line every run.
  const next = (seed) => (seed * 1103515245 + 12345) % 2147483648
  for (const language of ["", ...LANGUAGES]) {
    Array.from({ length: 400 }).reduce((carry) => {
      const draws = Array.from({ length: 1 + carry.seed % 24 }).reduce((acc) => [...acc, next(acc.at(-1))], [next(carry.seed)])
      const line = draws.slice(1).map((seed) => pieces[seed % pieces.length]).join("")
      const result = tokenizeLine(line, language, carry.state)
      assert.equal(problemOf(line, result), undefined, `${language}: ${JSON.stringify(line)} from ${JSON.stringify(carry.state)}`)
      return { seed: draws.at(-1), state: result.state }
    }, { seed: 7, state: "" })
  }
})

test("pathological lines tokenize in well under 50 ms in every language", () => {
  const lines = ["\"".repeat(5000), "/*".repeat(2500), "a".repeat(100000), "\\".repeat(5000), "'".repeat(5000), "`".repeat(5000), "<".repeat(5000), "- ".repeat(2500),
    "(/[".repeat(1667), "a:".repeat(2500), "a:b(".repeat(1250), "*a ".repeat(1667), "_a ".repeat(1667), "[(".repeat(2500), "1".repeat(4999) + "x", `a${" ".repeat(4990)}x: 1`]
  for (const language of ["", ...LANGUAGES]) {
    for (const line of lines) {
      // Each line from the top level and from the state it leaves open, such as inside a string.
      for (const state of ["", tokenizeLine(line, language).state]) {
        const timed = () => {
          const started = performance.now()
          tokenizeLine(line, language, state)
          return performance.now() - started
        }
        const started = performance.now()
        const result = tokenizeLine(line, language, state)
        // The editor's frame budget is the bound. A try the scheduler held up is timed again: the
        // fastest of three counts, as only the tokenizer's own work is measured.
        const took = [0, 1].reduce((fastest) => fastest < 50 ? fastest : Math.min(fastest, timed()), performance.now() - started)
        assert.ok(took < 50, `${language}: ${JSON.stringify(line.slice(0, 12))}... took ${took.toFixed(1)} ms`)
        assert.equal(problemOf(line, result), undefined, `${language}: ${JSON.stringify(line.slice(0, 12))}...`)
      }
    }
  }
})

// About 40 characters a line, with block comments, template literals, strings and numbers.
const SNIPPET = [
  "/**",
  " * Loads the settings for one project and counts them.",
  " */",
  "import { readFile, writeFile } from \"node:fs/promises\"",
  "const LIMIT = 0x1f_ff + 1_000n * 2.5e-3 // bytes",
  "export async function load(dir, options = {}) {",
  "  const text = await readFile(dir, 'utf8') ?? '' // whole file",
  "  const name = `settings-${options.id ?? 0}.json`",
  "  if (text.length > LIMIT) return undefined // too large",
  "  /* a block comment that spans",
  "     across two lines */ let count = 0, total = 0",
  "  for (const line of text.split(\"\\n\")) { // each line",
  "    count += line.trim() ? 1 : 0 // tally lines",
  "    total = Math.max(total, line.length * 2)",
  "  }",
  "  const message = `found ${count} entries",
  "    in ${name} after ${Date.now() - 1}ms`",
  "  return { name, count, message, ok: true, at: Date.now() }",
  "}",
  "",
  "class Store extends Map { // a cache keyed by path",
  "  #hits = 0 // a private counter of lookups",
  "  get(key) { this.#hits++; return super.get(key) }",
  "  static of(...items) { return new Store(items) }",
  "}",
  "const pairs = [[1, \"one\"], [2, 'two\\'s'], [3, null]]",
  "export const sum = pairs.reduce((a, b) => a + b[0], 0) // 6",
  "console.log(sum === 6 ? \"yes\" : \"no\", undefined)",
  "while (false) { if (sum < 0) break; else continue } // never",
  "const ratio = (sum / pairs.length) * 100 - 0.5 /* % */",
]

test("50,000 lines of JavaScript tokenize with their states threaded about as fast as each line alone", (t) => {
  const lines = Array.from({ length: 50_000 }, (_, index) => SNIPPET[index % SNIPPET.length])
  assert.ok(new Set(statesOf(SNIPPET, "javascript").filter(Boolean)).size >= 2, "the snippet opens block comments and template literals across lines")
  // Threading states costs each line its own length: timed against the same lines each tokenized from
  // the top level, alternately (the fastest of three each, after a first run that compiles it), the
  // threaded run takes about as long, and work that grows with the lines before thousands of times.
  // Runs of one size are compared, as their garbage collection in a busy test process can take
  // several times their own work.
  const threaded = () => lines.reduce((state, line) => tokenizeLine(line, "javascript", state).state, "")
  const alone = () => lines.forEach((line) => tokenizeLine(line, "javascript"))
  const timed = (tokenize) => {
    const started = performance.now()
    tokenize()
    return performance.now() - started
  }
  const end = threaded()
  const runs = [0, 1, 2].map(() => [timed(alone), timed(threaded)])
  const [each, took] = [0, 1].map((side) => Math.min(...runs.map((run) => run[side])))
  const chars = lines.reduce((sum, line) => sum + line.length, 0)
  t.diagnostic(`tokenized ${lines.length} lines (${(chars / lines.length).toFixed(1)} characters a line) in ${took.toFixed(1)} ms, each from the top level in ${each.toFixed(1)} ms`)
  assert.equal(end, "", "every comment and template literal closes")
  assert.ok(took < 4 * each, `${lines.length} threaded lines took ${took.toFixed(1)} ms, each from the top level ${each.toFixed(1)} ms`)
})
