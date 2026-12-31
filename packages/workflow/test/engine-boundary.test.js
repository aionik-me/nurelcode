import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { readdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

// Q180 S1: a syntactic inventory, not an alias-aware JavaScript analysis. These spellings
// expose the remaining migration work; neutral wrappers and runtime behaviour need the
// engine contract checks too. Generation adapters own their runtime coupling.
const adapter = (file) => /^engine\/v\d+\//.test(file)
const RULES = {
  sdkCalls: /\bclient(?:\?\.|\.)(?:session|file|find|vcs|pty|tui|permission|global|event|project|instance|mcp|provider|config|agent|command)(?:(?:\?\.|\.)[A-Za-z_$][\w$]*|(?:\?\.)?\[[^\]\n]+\])+\s*(?:\?\.)?\(/g,
  tuiReads: /\bapi(?:(?:\?\.|\.)[A-Za-z_$][\w$]*|(?:\?\.)?\[[^\]\n]+\])/g,
  eventNames: /["'](?:(?:server|session|message|permission|file|todo|installation|mcp|lsp|project|vcs|pty|command|instance|global)\.|tui\.(?!jsonc?["']))[a-z][a-z.]*["']/g,
  toolNames: /["'](?:bash|task|edit|patch|todowrite|todoread|webfetch|websearch|glob|grep|read|write|list|multiedit|question|skill|lsp)["']/g,
  runtimePaths: /\bopencode\/(?:locks|themes)\b|["']opencode["']\s*,\s*["'](?:locks|themes)["']|["'`]tui\.jsonc?["'`]|["'`]internal:[^"'`\r\n]*["'`]/g,
  partWrites: /\boutput\.(?:parts|messages|message)\s*(?:=(?!=)|\.\s*(?:push|unshift|splice|pop|shift)\s*\()|\bpart\.(?:type|text|synthetic|ignored|state|metadata)\s*=(?!=)|\btype\s*:\s*["'](?:text|reasoning|tool|file|step-start|step-finish|compaction|snapshot|patch|retry|agent|subtask)["']/g,
  idMinting: /["'`](?:prt|msg)_/g,
}

const src = fileURLToPath(new URL("../src/", import.meta.url))
const baselineFile = fileURLToPath(new URL("engine-boundary.json", import.meta.url))
const files = (await readdir(src, { recursive: true })).filter((file) => /\.(?:js|jsx|mjs)$/.test(file) && !adapter(file)).sort()
const current = Object.fromEntries((await Promise.all(files.map(async (file) => [file, measure(await readFile(path.join(src, file), "utf8"))])))
  .filter(([, counts]) => Object.keys(counts).length))
const record = process.argv.includes("--record")
const baseline = record && !existsSync(baselineFile) ? undefined : JSON.parse(await readFile(baselineFile, "utf8"))

if (record) {
  if (baseline) assert.deepEqual(regressions(baseline.files, current), [], "Recording may only lower the reviewed baseline")
  await writeFile(baselineFile, JSON.stringify({ version: 1, files: current }, null, 2) + "\n")
} else {
  test("backend coupling never grows or moves into a new feature file", () => {
    assert.equal(baseline.version, 1)
    assert.deepEqual(regressions(baseline.files, current), [],
      "Put new runtime coupling behind an adapter; do not raise the baseline to admit it")
    assert.deepEqual(current, baseline.files,
      "Record removed coupling with: node test/engine-boundary.test.js --record (only decreases are accepted)")
  })

  test("the coupling inventory sees direct, optional and dynamic SDK and TUI access", () => {
    const measured = measure('client.session.get({}); input.client?.session?.[operation]({}); props.api.client.file.read({}); api?.theme.current; api[member]')
    assert.deepEqual(measured, { sdkCalls: 3, tuiReads: 3 })
  })

  test("the coupling inventory sees event, tool, path, part and identifier spellings", () => {
    assert.deepEqual(measure('const event = "permission.asked"; const tool = "bash"; path.join(root, "opencode", "locks"); const config = "tui.json"; const id = "internal:coder"; output.parts.push({ type: "text" }); const id2 = `prt_${time}`; const id3 = `msg_${partID()}`'),
      { eventNames: 1, toolNames: 1, runtimePaths: 3, partWrites: 2, idMinting: 2 })
  })

  test("Git search and a credential pattern do not mask runtime calls on the same line", () => {
    const source = 'spawn("git", ["--no-pager", "grep", "--no-textconv", "-n"]); const pattern = /api[_ -]?key/i'
    assert.deepEqual(measure(source), {})
    assert.deepEqual(measure(source + '; tool("grep"); api[key]; api.theme'), { tuiReads: 2, toolNames: 1 })
  })

  test("media arguments are distinct from identically named runtime tools and events", () => {
    const media = [
      'path.join(name, "project.godot"); diagnostic("/usr/bin/pactl", ["list", "short", "sources"], env)',
      'run(program, ["-f", "json", "list", "sources"], options)',
      'path.join(dir, "project.json"); const files = { "project.json": JSON.stringify(spec) }',
      'const options = { mode: "edit", previs: true }; if (args.previs && args.mode !== "edit") refuse()',
      'ffmpeg(found, ["-pattern_type", "glob", "-i", source]); call(["patch", take, "--layers", recipe])',
    ].join("\n")
    assert.deepEqual(measure(media), {})
    assert.deepEqual(measure('emit("project.godot"); tool("list", "sources")'), { eventNames: 1, toolNames: 1 })
    assert.deepEqual(measure(media + '\nclient.session.get({}); run("edit"); run("glob"); run("patch"); emit("project.json")'),
      { sdkCalls: 1, eventNames: 1, toolNames: 3 })
    assert.deepEqual(measure('call(["patch", take]); const opts = { mode: "edit" }; emit("project.updated")'),
      { eventNames: 1, toolNames: 2 })
  })

  test("comments do not spend the coupling budget and quoted URLs remain whole", () => {
    assert.deepEqual(measure('// client.session.get({}); "bash"\n/* api.theme.current; "file.edited" */\nconst url = "https://host/path"; client.session.get({})'), { sdkCalls: 1 })
  })

  test("recording cannot hide growth, a new category or a new coupled file", () => {
    assert.deepEqual(regressions({ "old.js": { sdkCalls: 2 } }, { "old.js": { sdkCalls: 3, tuiReads: 1 }, "new.js": { eventNames: 1 } }),
      ["old.js sdkCalls: 3 > 2", "old.js tuiReads: 1 > 0", "new.js eventNames: 1 > 0"])
    assert.deepEqual(regressions({ "old.js": { sdkCalls: 2 } }, {}), [])
  })
}

function measure(source) {
  // Preserve quoted strings and templates before removing comments, so URLs and runtime
  // names inside literals remain visible. Counts are conservative lexical sites: a quoted
  // tool word can also be an ordinary operation, and aliases/computed spellings need review.
  const code = source.replace(/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\/\/[^\n]*|\/\*[\s\S]*?\*\/)/g,
    (text, literal) => literal ?? text.replace(/[^\n]/g, " "))
  return Object.fromEntries(Object.entries(RULES).map(([kind, pattern]) => {
    const matches = [...code.matchAll(pattern)]
    if (kind === "tuiReads") {
      // A trailing binary minus without a right operand cannot be a computed property.
      return [kind, matches.filter(match => !match[0].endsWith(" -]")).length]
    }
    return [kind, kind === "eventNames" || kind === "toolNames" ? matches.filter((match) => !externalArgument(match)).length : matches.length]
  }).filter(([, count]) => count))
}

// External programs reuse runtime vocabulary. Require the surrounding argument
// syntax and still inspect every other name, including those on the same line.
function externalArgument(match) {
  const before = match.input.slice(Math.max(0, match.index - 80), match.index)
  const after = match.input.slice(match.index + match[0].length, match.index + match[0].length + 80)
  switch (match[0].slice(1, -1)) {
    case "grep": return /spawn\("git",\s*\["--no-pager",\s*$/.test(before) && /^,\s*"--no-textconv"/.test(after)
    case "list": return /execute\(\[settings\.entry,\s*$/.test(before) && /^\], vars\)/.test(after)
      || /diagnostic\("\/usr\/bin\/pactl",\s*\[$/.test(before) && /^,\s*"short",\s*"(?:sources|sinks)"\]/.test(after)
      || /run\(program,\s*\["-f",\s*"json",\s*$/.test(before) && /^,\s*"sources"\]/.test(after)
    case "project.godot": return /\bpath\.join\(\w+,\s*$/.test(before) && /^\)/.test(after)
    case "project.json": return /\bpath\.join\(\w+,\s*$/.test(before) || /^\s*:\s*JSON\.stringify\(/.test(after)
    case "edit": return /\bmode:\s*$/.test(before) && /^\s*,\s*previs:/.test(after) || /\bprevis\s*&&\s*\w+\.mode\s*!==\s*$/.test(before)
    case "glob": return /["']-pattern_type["'],\s*$/.test(before) && /^\s*,\s*["']-i["']/.test(after)
    case "patch": return /\bcall\(\[\s*$/.test(before) && /^\s*,\s*\w+,\s*["']--layers["']/.test(after)
    default: return false
  }
}

function regressions(before, after) {
  return Object.entries(after).flatMap(([file, counts]) => Object.entries(counts)
    .filter(([kind, count]) => count > (before[file]?.[kind] ?? 0))
    .map(([kind, count]) => `${file} ${kind}: ${count} > ${before[file]?.[kind] ?? 0}`))
}
