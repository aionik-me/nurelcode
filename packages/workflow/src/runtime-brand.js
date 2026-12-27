import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { chmod, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { RUNTIME, banner, cli } from "./engine/index.js"
import { privateEnvironment } from "./privacy.js"
import { escapeRegExp } from "./escape-regexp.js"

// The runtime's own on-screen text says OpenCode. Its binary is a Bun-compiled executable whose
// JavaScript sits in it as plain text at fixed offsets, so NurelCode's private copy is reworded in
// place, every string keeping its length: "NurelCode" is one letter longer than "OpenCode", and each
// string takes the letter back from its own wording or leaves its old text as it was. A branded
// binary takes the pristine one's place only once it runs and prints the same version; anything else
// keeps the runtime as npm installed it, and the install goes on. brand.json beside the install
// says what was changed, what was left and why.

// Raised whenever the rules below change: an install branded under older rules is branded again.
const RULES = 2

// Where a Bun-compiled executable's embedded module graph ends.
const TRAILER = Buffer.from("\n---- Bun! ----\n")

// The exit epilogue's resume command, as a pattern.
const RESUME = escapeRegExp(banner.resume)

// Where the text may name the runtime, or point at the runtime's own commands and site.
const CANDIDATES = new RegExp(`OpenCode|Run \`opencode\`|opencode crashed|opencode mcp auth|${RESUME}|["'\`]opencode ["'\`]|https?://(?:[\\w-]+\\.)?opencode\\.ai/docs|https?://github\\.com/[\\w-]+/opencode`, "g")

// Text that names the runtime's own commands and links and stays: what a user would run or open.
const KEPT = [
  [new RegExp(RESUME), "the runtime's exit hint, which NurelCode reads to show its own"],
  [/opencode mcp auth/, "names a runtime command nurelcode does not take directly (nurelcode run -- mcp auth NAME runs it)"],
  [/:\/\//, "a link to the runtime's own site or repository"],
]

// Whole strings reworded as they are: the crash screen's title, and its version line, which shows the runtime's version.
const EXACT = { "opencode crashed": "NurelCode failed", "opencode ": "Runtime v" }

// Phrases reworded to fit "NurelCode" in the space "OpenCode" took. Anything else that names the
// runtime takes "NurelCode" and gives the letter back by dropping a sentence's final period, or stays.
const PHRASES = [
  [/until OpenCode is restarted/g, "until NurelCode restarts"],
  [/Tell OpenCode what to do differently/g, "Tell NurelCode what to do instead"],
  [/this version of OpenCode Server/g, "this NurelCode Server version"],
  [/OpenCode is now (connected|authorized)/g, "NurelCode is $1"],
  [/OpenCode couldn't finish connecting/g, "NurelCode couldn't connect"],
  [/OpenCode couldn't complete/g, "NurelCode couldn't finish"],
  [/try again from OpenCode/g, "retry from NurelCode"],
  [/Thank you for using OpenCode/g, "Thanks for using NurelCode"],
  [/prevent OpenCode from/g, "stop NurelCode from"],
  [/headless API access to OpenCode/g, "headless NurelCode API access"],
  [/close OpenCode/g, "quit NurelCode"],
  [/OpenCode Default/g, "NurelCode Sounds"],
  [/Run `opencode`/g, "Run `nurelcode`"],
]

/**
 * Makes the runtime installed in `folder` say NurelCode where its own text says OpenCode, and records
 * the outcome in `folder`/brand.json. Cheap when the binary is the one recorded; a pristine or changed
 * binary (an install, upgrade or repair) is branded again. Never rejects: a runtime that cannot be
 * branded runs as installed. Resolves to the record, undefined when there is no runtime binary.
 * Callers hold the runtime's install lock. Only setup's own copy is ever written (ownCopy).
 */
export async function brandRuntime(folder, log = () => {}) {
  const binary = await ownCopy(folder)
  if (!binary) return undefined
  return brandBinary(binary, path.join(folder, "brand.json"), log).catch(() => undefined)
}

// The runtime binary setup or update installed in `folder` (its package.json carries the name
// replaceRuntime in src/runtime.js gives it), as a real path, when every step from `folder` to it
// stays inside `folder`. A folder that is itself a link, or a package linked in from elsewhere, is
// another install's: release gates and tests link a shared pinned runtime in this way, and hash it.
// Undefined for any of those, which branding then never writes to.
async function ownCopy(folder) {
  const read = (file) => readFile(file, "utf8").then(JSON.parse).catch(() => undefined)
  const [manifest, runtime, real, parent] = await Promise.all([read(path.join(folder, "package.json")), read(path.join(folder, "node_modules", RUNTIME.package, "package.json")),
    realpath(folder).catch(() => undefined), realpath(path.dirname(folder)).catch(() => undefined)])
  const bin = typeof runtime?.bin === "string" ? runtime.bin : runtime?.bin?.[RUNTIME.binary]
  if (manifest?.name !== "nurelcode-runtime" || typeof bin !== "string" || !real || real !== path.join(parent, path.basename(folder))) return undefined
  const binary = await realpath(path.join(real, "node_modules", RUNTIME.package, bin)).catch(() => undefined)
  return binary?.startsWith(`${real}${path.sep}`) ? binary : undefined
}

/**
 * Brands the runtime executable `binary` (brandRuntime), recording in `stateFile`: rules (RULES),
 * binary, key (the file's identity), status (branded, unchanged or kept), reason (why it was kept),
 * source (the pristine binary's sha256), branded (the branded binary's sha256), runtime (its
 * --version), changed ({ module, at, before, after }) and skipped ({ module, at, text, reason }).
 */
export async function brandBinary(binary, stateFile, log = () => {}) {
  const info = await stat(binary).catch(() => undefined)
  if (!info) return undefined
  const recorded = await readFile(stateFile, "utf8").then(JSON.parse).catch(() => undefined)
  if (recorded?.rules === RULES && recorded.key === fileKey(info)) return recorded
  const outcome = await rebrand(binary, info, recorded, stateFile, log).catch((error) => ({ status: "kept", reason: error.message, changed: [], skipped: [] }))
  const record = { ...outcome, rules: RULES, binary: await realpath(binary).catch(() => binary), key: fileKey(await stat(binary).catch(() => info)) }
  await writeRecord(stateFile, record).catch(() => {})
  // The record as brand.json holds it, which a later launch reads back.
  return JSON.parse(JSON.stringify(record))
}

// brand.json, whole or not at all: a pass cut off while writing it leaves the one before.
async function writeRecord(file, record) {
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`)
  await rename(temporary, file).catch(async (error) => {
    await rm(temporary, { force: true })
    throw error
  })
}

/**
 * What doctor says, in one line, about the runtime's text, for the runtime `executable` a session
 * starts: nothing unless it is the binary brandRuntime recorded in `folder`.
 */
export async function brandHealth(folder, executable) {
  const record = await readFile(path.join(folder, "brand.json"), "utf8").then(JSON.parse).catch(() => undefined)
  if (!record?.binary) return ""
  const [own, used] = await Promise.all([realpath(record.binary).catch(() => undefined), realpath(executable).catch(() => undefined)])
  if (!own || own !== used) return ""
  if (fileKey(await stat(own)) !== record.key) return "Runtime text: the runtime's own wording until the next launch rewords it\n"
  if (record.status === "kept") return `Runtime text: the runtime's own wording (${record.reason}); the runtime runs as installed, and its next install tries again\n`
  return `Runtime text: NurelCode (${record.changed.length} strings), ${record.skipped.length} left (${path.join(folder, "brand.json")})\n`
}

/**
 * The rewording of a Bun-compiled executable's bytes, without changing them: the server-side
 * JavaScript modules of its embedded module graph, each with the strings to rewrite ({ at, before,
 * after, fill }: `at` the file offset of the string's text, `before` and `after` that text as latin1
 * of equal length, `fill` the file ranges of its text outside template expressions), and the
 * strings left as they are, with why. Throws when the bytes hold no module graph it can read.
 */
export function brandText(bytes) {
  const units = embeddedModules(bytes)
  const scanned = units.map((unit) => {
    const text = bytes.toString("latin1", unit.start, unit.start + unit.length)
    if (unit.bytecode) return { unit, edits: [], skipped: text.search(CANDIDATES) < 0 ? [] : [{ module: unit.name, at: unit.start, text: "", reason: "the module also runs from precompiled bytecode, which would keep its old text" }] }
    const matches = [...text.matchAll(CANDIDATES)].map((match) => ({ match, literal: enclosingLiteral(text, /^["'`]/.test(match[0]) ? match.index + 1 : match.index) }))
    const literals = new Map(matches.filter((item) => item.literal).map((item) => [item.literal.open, item.literal]))
    // An occurrence no clean string holds (a word in code, or in a string too tangled to read) is
    // listed unless it is part of an identifier, or sits in a string another occurrence found.
    const loose = matches.filter((item) => !item.literal && (item.match[0] !== "OpenCode" || wholeWord(text, item.match.index, item.match[0].length))
      && ![...literals.values()].some((literal) => item.match.index > literal.open && item.match.index < literal.close))
      .map((item) => ({ module: unit.name, at: unit.start + item.match.index, text: text.slice(Math.max(0, item.match.index - 40), item.match.index + 60),
        reason: KEPT.find(([pattern]) => pattern.test(item.match[0]))?.[1] ?? "not in a plain string NurelCode can reword safely" }))
    const results = [...literals.values()].map((literal) => ({ literal, result: reword(text, literal) }))
    const edits = results.filter((item) => item.result.after !== undefined).map((item) => ({ at: unit.start + item.literal.open + 1, before: item.literal.content, after: item.result.after,
      fill: item.literal.statics.map(([from, to]) => [unit.start + from, unit.start + to]) }))
    const skipped = results.filter((item) => item.result.reason).map((item) => ({ module: unit.name, at: unit.start + item.literal.open + 1, text: item.literal.content, reason: item.result.reason }))
    return { unit, edits: [...edits, ...compactShellPreview(unit, text)], skipped: [...skipped, ...loose] }
  })
  return { modules: scanned.filter((item) => item.edits.length).map((item) => ({ ...item.unit, edits: item.edits })), skipped: scanned.flatMap((item) => item.skipped) }
}

// The pinned terminal has no plugin slot for shell results. Only adjust its display
// constants, never the command, stored output, expanded branch or click handler.
// Bundler identifiers vary by platform. Require one complete, known renderer.
function compactShellPreview(unit, text) {
  if (RUNTIME.version !== "1.19.4") return []
  const controls = [...text.matchAll(/"Click to collapse":"Click to expand"/g)]
  const shells = controls.map(({ index }) => {
    const start = text.lastIndexOf("function ", index)
    if (start < 0 || index - start > 1800) return
    const body = text.slice(start, index)
    if (!body.includes(".input.command)") || !body.includes("get onClick()")) return
    const limits = /\.metadata\.output\)\?\.trim\(\)\?\?""[^;]{1,60}=>(10)\*Math\.max\(20,\w+\.width-6\)\),\w+=\w+\(\(\)=>\w+\(\w+\(\),(10),\w+\(\)\)\)/d.exec(body)
    const gap = /"box"\);return \w+\(\w+,"gap",(1)\)/d.exec(body)
    if (!limits || !gap || !body.includes(".overflow)return ")) return
    const offset = unit.start + start
    return [
      { at: offset + limits.indices[1][0], before: "10", after: " 4" },
      { at: offset + limits.indices[2][0], before: "10", after: " 4" },
      { at: offset + gap.indices[1][0], before: "1", after: "0" },
    ]
  }).filter(Boolean)
  return shells.length === 1 ? shells[0] : []
}

async function rebrand(binary, info, recorded, stateFile, log) {
  const bytes = await readFile(binary)
  const sha = createHash("sha256").update(bytes).digest("hex")
  // A pass cut off between putting the branded binary in place and recording it left its record of
  // the swap (pending): that binary is the branded one, its source the pristine one it came from.
  const pending = recorded?.pending
  if (pending?.rules === RULES && sha === pending.branded) return { status: "branded", source: pending.source, branded: pending.branded, runtime: pending.runtime, changed: pending.changed, skipped: pending.skipped }
  if (sha === recorded?.branded && recorded.rules === RULES) return recorded
  // A binary branded under older rules keeps the pristine one it came from as its source.
  const earlier = sha === recorded?.branded ? recorded : undefined
  const source = earlier?.source ?? sha
  const pass = brandText(bytes)
  const checked = await checkModules(pass.modules)
  const changes = checked.modules.flatMap((unit) => unit.edits.map((edit) => ({ module: unit.name, at: edit.at, before: edit.before, after: edit.after })))
  const skipped = [...pass.skipped, ...checked.skipped]
  const changed = [...earlier?.changed ?? [], ...changes]
  // The runtime as installed never says NurelCode: a binary that does, with no record of it, was
  // reworded by a pass whose record is gone (or a copy of such a binary). Its pristine source is unknown.
  if (!changes.length && !earlier && bytes.includes("NurelCode")) return { status: "branded", source: undefined, branded: sha, runtime: undefined, changed, skipped,
    reason: "reworded by an earlier pass whose record is gone, so its pristine source is unknown" }
  if (!changes.length) return { status: changed.length ? "branded" : "unchanged", source, branded: changed.length ? sha : undefined, runtime: earlier?.runtime, changed, skipped }
  log("Making the runtime's own text say NurelCode (once per install)…")
  // Recorded before the swap, so a pass cut off after it still knows the binary in place is branded.
  const recordSwap = (branded, runtime) => writeRecord(stateFile, { ...recorded ?? {}, pending: { rules: RULES, source, branded, runtime, changed, skipped } })
  const swapped = await swap(binary, info, bytes, checked.modules.flatMap((unit) => unit.edits), recordSwap).catch((error) => ({ error }))
  if (swapped.error) return { status: "kept", reason: swapped.error.message, source, branded: earlier?.branded, runtime: earlier?.runtime, changed: earlier?.changed ?? [], skipped }
  return { status: "branded", source, branded: swapped.sha, runtime: swapped.version, changed, skipped }
}

// Writes the branded binary beside `binary`, signs it where macOS needs that, and puts it in place
// once it prints the version the pristine one does and answers --help, and recordSwap(sha, version)
// has recorded it; otherwise removes it and rejects.
async function swap(binary, info, bytes, edits, recordSwap) {
  const run = (file, args) => promisify(execFile)(file, args, { env: privateEnvironment(), timeout: 60000 }).then((result) => result.stdout)
  const version = await run(binary, cli.version())
  edits.forEach((edit) => bytes.write(edit.after, edit.at, "latin1"))
  const temporary = `${binary}.brand-${process.pid}.tmp`
  // Copies a pass that was killed part way left (one pass runs at a time, under the install lock).
  const folder = path.dirname(binary)
  await Promise.all((await readdir(folder)).filter((name) => name.startsWith(`${path.basename(binary)}.brand-`)).map((name) => rm(path.join(folder, name), { force: true })))
  const discard = (error) => rm(temporary, { force: true }).then(() => { throw error })
  const problem = (what) => (error) => discard(new Error(`${what}: ${(error.stderr?.trim() || error.message).split("\n")[0].slice(0, 300)}`))
  await writeFile(temporary, bytes, { mode: 0o700 }).catch(discard)
  await chmod(temporary, info.mode & 0o7777).catch(discard)
  // macOS kills an executable whose code signature no longer matches it. An ad hoc signature keeps
  // the runtime's identifier and the entitlements its JIT needs.
  if (machO(bytes)) await promisify(execFile)("codesign", ["--force", "--sign", "-", "--preserve-metadata=identifier,entitlements,flags,runtime", temporary], { timeout: 300000 })
    .catch(problem("codesign could not sign the reworded runtime"))
  const printed = await run(temporary, cli.version()).catch(problem("the reworded runtime does not run"))
  if (printed !== version) await discard(new Error(`the reworded runtime printed version ${printed.trim() || "nothing"}, not ${version.trim()}`))
  await run(temporary, cli.help()).catch(problem("the reworded runtime's help failed"))
  const sha = createHash("sha256").update(await readFile(temporary).catch(discard)).digest("hex")
  await recordSwap(sha, version.trim()).catch(problem("brand.json could not record the swap"))
  await rename(temporary, binary).catch(discard)
  return { sha, version: version.trim() }
}

// Proves each rewritten string is text: its module, with every such string's text filled with a
// character that is a syntax error anywhere but inside a string, must still parse. A module that does
// not (or that Node cannot parse at all) keeps its text, and its strings are listed as skipped.
async function checkModules(modules) {
  if (!modules.length) return { modules: [], skipped: [] }
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-runtime-brand-"))
  const results = await Promise.all(modules.map(async (unit, index) => {
    const filled = Buffer.from(unit.code)
    unit.edits.forEach((edit) => {
      if (!edit.fill) return filled.write(edit.after, edit.at - unit.start, "latin1")
      edit.fill.forEach(([from, to]) => filled.fill(1, from - unit.start, to - unit.start))
    })
    const file = path.join(folder, `${index}.${unit.format === 2 ? "cjs" : "mjs"}`)
    await writeFile(file, filled)
    return promisify(execFile)(process.execPath, ["--check", file], { timeout: 120000, maxBuffer: 16 * 1024 * 1024 }).then(() => true, () => false)
  })).finally(() => rm(folder, { recursive: true, force: true }))
  return { modules: modules.filter((_, index) => results[index]),
    skipped: modules.filter((_, index) => !results[index]).flatMap((unit) => unit.edits.map((edit) => ({ module: unit.name, at: edit.at, text: edit.before, reason: "its module did not parse with this string as text, so it may not be one" }))) }
}

// The JavaScript modules of a Bun-compiled executable that run in the runtime itself, not the web
// pages it serves: { name, start, length, format, bytecode, code }. The graph's payload ends with an
// offsets record (its byte count, then the module table's offset and size) before the trailer; every
// offset is relative to the payload's start. Each table entry holds pointers (offset and length) to
// the module's name, contents, source map, bytecode and so on, then its encoding, loader, module
// format and side bytes; Bun has grown it a pointer at a time, and only a width under which every
// entry reads as a module is taken.
function embeddedModules(bytes) {
  const trailer = bytes.lastIndexOf(TRAILER)
  if (trailer < 32) throw new Error("the runtime is not a Bun executable NurelCode can read")
  const offsets = trailer - 32
  const base = offsets - Number(bytes.readBigUInt64LE(offsets))
  const table = base + bytes.readUInt32LE(offsets + 8)
  const size = bytes.readUInt32LE(offsets + 12)
  const pointer = (at) => ({ start: base + bytes.readUInt32LE(at), length: bytes.readUInt32LE(at + 4) })
  const inside = (item) => item.start >= base && item.start + item.length <= offsets
  const read = (width) => Array.from({ length: size / width }, (_, index) => {
    const at = table + index * width
    const name = pointer(at)
    const contents = pointer(at + 8)
    if (!inside(name) || !inside(contents) || !/^(?:\/\$bunfs\/|B:\/~BUN\/)/.test(bytes.toString("latin1", name.start, name.start + Math.min(name.length, 9)))) return undefined
    return { name: bytes.toString("utf8", name.start, name.start + name.length), start: contents.start, length: contents.length,
      bytecode: pointer(at + 24).length > 0, loader: bytes[at + width - 3], format: bytes[at + width - 2], side: bytes[at + width - 1] }
  })
  const valid = base >= 0 && table >= base && table + size <= offsets
  const entries = valid ? [52, 44, 36].filter((width) => size > 0 && size % width === 0).map(read).find((list) => list.every(Boolean)) : undefined
  if (!entries) throw new Error("the runtime's embedded modules are laid out in a way NurelCode cannot read")
  // Loaders 0-3 are Bun's jsx, js, ts and tsx; side 0 is the server, where the runtime itself runs.
  return entries.filter((entry) => entry.loader <= 3 && entry.side === 0)
    .map((entry) => ({ name: entry.name, start: entry.start, length: entry.length, format: entry.format, bytecode: entry.bytecode, code: bytes.subarray(entry.start, entry.start + entry.length) }))
}

// The string literal of `text` holding the character at `index`: { open, close, quote, content,
// statics } (the offsets of its quotes, its text, and the ranges of that text outside template
// expressions), when exactly one kind of quote encloses it cleanly. A template's expressions must be
// plain (no quotes, braces or backslashes in them), and the literal must sit where a value can: after
// an operator, punctuation or a keyword, and before punctuation or an operator.
function enclosingLiteral(text, index) {
  const found = ['"', "'", "`"].map((quote) => literalAround(text, index, quote)).filter(Boolean)
  return found.length === 1 ? found[0] : undefined
}

function literalAround(text, index, quote) {
  const open = previousQuote(text, index, quote)
  if (open < 0 || index - open > 4000 || (quote !== "`" && text.slice(open, index).includes("\n"))) return undefined
  const statics = []
  const scan = { at: open + 1, from: open + 1 }
  while (scan.at < text.length && scan.at - open < 8000 && text[scan.at] !== quote) {
    if (text[scan.at] === "\\") scan.at += 2
    else if (quote !== "`" && text[scan.at] === "\n") return undefined
    else if (quote === "`" && text.startsWith("${", scan.at)) {
      const end = text.indexOf("}", scan.at)
      if (end < 0 || !/^\$\{[^{}`'"\\]*\}$/.test(text.slice(scan.at, end + 1)) || (index > scan.at && index <= end)) return undefined
      statics.push([scan.from, scan.at])
      scan.at = end + 1
      scan.from = scan.at
    } else scan.at += 1
  }
  const close = scan.at
  if (text[close] !== quote || close <= index) return undefined
  statics.push([scan.from, close])
  const before = text.slice(Math.max(0, open - 12), open)
  if (!/(?:[(,:=[?!{;+|&]|\s|(?:^|[^\w$.])(?:return|throw|yield|await|else|void|typeof|in|of|do|case))$/.test(before)) return undefined
  if (!/^(?:[),;:}\]+?.|&=!]|\s|$)/.test(text.slice(close + 1, close + 2))) return undefined
  return { open, close, quote, content: text.slice(open + 1, close), statics }
}

// The nearest unescaped `quote` before `index`.
function previousQuote(text, index, quote) {
  const at = text.lastIndexOf(quote, index - 1)
  if (at < 0 || !escaped(text, at)) return at
  return previousQuote(text, at, quote)
}

function escaped(text, at) {
  const slashes = text.slice(Math.max(0, at - 64), at).match(/\\*$/)[0].length
  return slashes % 2 === 1
}

function wholeWord(text, index, length) {
  return !/[\w$./@-]/.test(text[index - 1] ?? "") && !/[\w$/@-]/.test(text[index + length] ?? "")
}

// The literal's new text, of the same length, or why it keeps its old one. Prose only: a string
// with spaces and other words, no code, markup or links. A string the runtime compares or looks
// things up by, rather than only shows, keeps its text.
function reword(text, literal) {
  const content = literal.content
  // Template expressions stand as one private character while the wording changes, and go back after.
  const expressions = literal.statics.slice(0, -1).map(([, to], index) => text.slice(to, literal.statics[index + 1][0]))
  const plain = literal.statics.map(([from, to]) => text.slice(from, to)).join("\uE000")
  if (literal.quote !== "`" && content.includes("${")) return { reason: "may sit inside a template, where it could be code" }
  const kept = KEPT.find(([pattern]) => pattern.test(plain))
  if (kept) return { reason: kept[1] }
  const exact = EXACT[plain]
  const prose = /\s/.test(plain) && !/OPENCODE_|[<>;=]/.test(plain) && !/[{}]/.test(plain.replace(/\{\/?[a-z]+\}/g, "")) && /[A-Za-z]{2,}/.test(plain.replace(/OpenCode/g, ""))
  if (exact === undefined && !prose) return { reason: /^OpenCode$/.test(plain) ? "a bare name, which the runtime may use as a value, with no room for NurelCode's extra letter" : "inside markup or code, not plain text" }
  const before = text.slice(Math.max(0, literal.open - 16), literal.open)
  const next = text.slice(literal.close + 1, literal.close + 2)
  if (/[=!]=$/.test(before) || /^[=!.]/.test(next) || /(?:^|[^\w$.])case\s*$/.test(before) || (next === ":" && /[{,]$/.test(before))
    || /\.(?:includes|startsWith|endsWith|indexOf|lastIndexOf|match|matchAll|search|replace|replaceAll|split|has|get|delete|test)\($|\bRegExp\($/.test(before))
    return { reason: "the runtime compares or looks things up by this text, so rewording it could change what it does" }
  const worded = exact ?? PHRASES.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), plain)
    // A runtime version is not a NurelCode version: "OpenCode 2" is the runtime's next major.
    .replace(/(?<![\w$./@-])OpenCode(?= (?:\d|\uE000))/g, (_, at, whole) => /(?:^|[.!?]\s+|\\n\s*|\n\s*)$/.test(whole.slice(0, at)) ? "Runtime" : "runtime")
    // The vendor's products (OpenCode Zen, Go, Console and its provider) keep their names.
    .replace(/(?<![\w$./@-])OpenCode(?![\w$/@-]|\.\w| (?:Zen|Go|Console|provider)\b)/g, "NurelCode")
  const left = /OpenCode/.test(worded) ? (/OpenCode (?:Zen|Go|Console|provider)\b/.test(worded) ? "names the runtime vendor's own product" : "not a whole word") : undefined
  if (worded === plain) return { reason: left ?? "nothing NurelCode rewords" }
  const parts = worded.split("\uE000")
  const joined = parts.map((part, index) => `${part}${expressions[index] ?? ""}`).join("")
  // A string something follows (concatenated with +) cannot take trailing spaces without showing them.
  const terminal = !/^\s*\+/.test(text.slice(literal.close + 1, literal.close + 4))
  const fitted = joined.length > content.length && terminal && /[^.]\.$/.test(content) && joined.endsWith(".") ? joined.slice(0, -1) : joined
  if (fitted.length > content.length) return { reason: "no room: NurelCode is a letter longer than OpenCode, and this wording has none to give back" }
  if (fitted.length < content.length && !terminal) return { reason: "the shorter wording would leave spaces before the text that follows it" }
  return { after: fitted.padEnd(content.length), reason: left }
}

function machO(bytes) {
  return [0xfeedfacf, 0xfeedface].includes(bytes.readUInt32LE(0)) || bytes.readUInt32BE(0) === 0xcafebabe
}

function fileKey(info) {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`
}
