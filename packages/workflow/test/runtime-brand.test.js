import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { RUNTIME } from "../src/engine/index.js"
import { brandBinary, brandHealth, brandText } from "../src/runtime-brand.js"
import { pinRuntime, privateBinary, runtimeExecutable, withRuntimeLaunch } from "../src/runtime.js"
import { removeLast } from "./fixtures/remove-last.js"

async function temporary(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-runtime-brand-"))
  removeLast(t, directory)
  return directory
}

// A launcher that prints `version` for --version, answers --help, and exits before the module graph after it.
const steady = (version = "1.2.3") => `#!/bin/sh\ncase "$1" in --version) echo ${version} ;; esac\nexit 0\n`
// One whose version changes once its own file says NurelCode: a branded copy that would not run as the original did.
const drifting = (version = "1.2.3") => `#!/bin/sh\ncase "$1" in --version) if grep -q "Nurel""Code" "$0"; then echo 9.9.9; else echo ${version}; fi ;; esac\nexit 0\n`

// A Bun-compiled executable as the runtime ships, reduced to what branding reads: the launcher, then
// a standalone module graph holding `modules` ({ name, code, loader (1: js), side (0: server),
// format (1: esm) }), its 52-byte table entries, the offsets record and the trailer.
function bunExecutable(launcher, modules) {
  const pieces = modules.flatMap((module) => [Buffer.from(`/$bunfs/root/${module.name}`), Buffer.from(module.code, "latin1")])
  const starts = pieces.reduce((list, piece) => [...list, list.at(-1) + piece.length], [0])
  const table = Buffer.alloc(modules.length * 52)
  modules.forEach((module, index) => {
    const at = index * 52
    table.writeUInt32LE(starts[index * 2], at)
    table.writeUInt32LE(pieces[index * 2].length, at + 4)
    table.writeUInt32LE(starts[index * 2 + 1], at + 8)
    table.writeUInt32LE(pieces[index * 2 + 1].length, at + 12)
    table.set([1, module.loader ?? 1, module.format ?? 1, module.side ?? 0], at + 48)
  })
  const offsets = Buffer.alloc(32)
  offsets.writeBigUInt64LE(BigInt(starts.at(-1) + table.length), 0)
  offsets.writeUInt32LE(starts.at(-1), 8)
  offsets.writeUInt32LE(table.length, 12)
  return Buffer.concat([Buffer.from(launcher), ...pieces, table, offsets, Buffer.from("\n---- Bun! ----\n")])
}

// The runtime's own text, as its bundle holds it (opencode-ai 1.19.4): the permission dialog, its reject stage, the update notices and the crash screen.
const DIALOG = [
  'var a={get title(){return"This will allow "+e.request.permission+" until OpenCode is restarted."}};',
  'd(U,E("This will allow the following patterns until OpenCode is restarted"));',
  'function p(e){return[`This will allow ${e.permission} until OpenCode is restarted.`,"This will allow the following patterns until OpenCode is restarted."]}',
  'n(r,"placeholder","Tell OpenCode what to do differently");',
  'd(L,E("An update is available. After installing, you\'ll be prompted to restart OpenCode."));',
  'var u=I.type==="major"?"Update successful! A restart is required. Run `opencode` to start OpenCode 2.0.":"Update successful! A restart is required.";',
  'var v=i.type==="major"?" to upgrade to OpenCode 2.0":" restart to use OpenCode 2.0";',
  'd(X,E("opencode crashed")),xe=E("opencode ");',
].join("\n")

const brandedTexts = (pass) => pass.modules.flatMap((unit) => unit.edits.map((edit) => edit.after))

test("every rewritten string keeps its length, and every byte outside the strings stays", () => {
  const bytes = bunExecutable(steady(), [{ name: "chunk-tui.js", code: DIALOG }, { name: "opencode", code: 'console.log("Thank you for using OpenCode!")' }])
  const pass = brandText(bytes)
  const edits = pass.modules.flatMap((unit) => unit.edits)
  assert.ok(edits.length >= 10, `the dialog's strings are rewritten: ${edits.length}`)
  for (const edit of edits) assert.equal(Buffer.byteLength(edit.after, "latin1"), Buffer.byteLength(edit.before, "latin1"), `${edit.before} -> ${edit.after}`)
  const branded = Buffer.from(bytes)
  edits.forEach((edit) => branded.write(edit.after, edit.at, "latin1"))
  assert.equal(branded.length, bytes.length)
  const outside = (buffer) => Buffer.concat(edits.toSorted((a, b) => a.at - b.at).reduce((list, edit, index, sorted) => [...list, buffer.subarray(index ? sorted[index - 1].at + sorted[index - 1].before.length : 0, edit.at)], [])
    .concat([buffer.subarray(edits.reduce((end, edit) => Math.max(end, edit.at + edit.before.length), 0))]))
  assert.ok(outside(branded).equals(outside(bytes)), "no byte outside a rewritten string changed")
  assert.equal(brandText(branded).modules.length, 0, "a branded bundle has nothing left to rewrite")
})

test("the permission dialog, its reject stage, the update notices and the crash screen say NurelCode", () => {
  const texts = brandedTexts(brandText(bunExecutable(steady(), [{ name: "chunk-tui.js", code: DIALOG }])))
  assert.deepEqual(texts, [
    " until NurelCode restarts.   ",
    "This will allow the following patterns until NurelCode restarts   ",
    "This will allow ${e.permission} until NurelCode restarts.   ",
    "This will allow the following patterns until NurelCode restarts.   ",
    "Tell NurelCode what to do instead   ",
    "An update is available. After installing, you'll be prompted to restart NurelCode",
    "Update successful! A restart is required. Run `nurelcode` to start runtime 2.0.",
    " to upgrade to runtime 2.0 ",
    " restart to use runtime 2.0 ",
    "NurelCode failed",
    "Runtime v",
  ])
})

test("names, links, paths, variables, packages and identifiers keep their text", () => {
  const code = [
    'class OpenCodeError extends Error{};var OpenCode=1,x=new OpenCodeError();',
    'var h={"X-BILLING-INVOKE-ORIGIN":"OpenCode",client_name:"OpenCode",client_uri:"https://opencode.ai"};',
    'var u="https://opencode.ai/docs",p="/usr/local/opencode/bin/OpenCode",e=process.env.OPENCODE_CONFIG,q="OPENCODE_DISABLE_AUTOUPDATE is set for OpenCode now";',
    'var k="opencode-ai",s="@opencode-ai/sdk",m=import.meta.OpenCode,n=a.OpenCode.b;',
    'var w="<title>OpenCode docs</title>",t=`Plugin requires opencode ${o} but running ${t}`;',
  ].join("\n")
  const pass = brandText(bunExecutable(steady(), [{ name: "chunk-names.js", code }]))
  assert.equal(pass.modules.length, 0, JSON.stringify(pass.modules.flatMap((unit) => unit.edits)))
  const reasons = Object.fromEntries(pass.skipped.map((item) => [item.text, item.reason]))
  assert.match(reasons.OpenCode, /bare name/)
  assert.match(reasons["https://opencode.ai/docs"], /link/)
  assert.match(reasons["OPENCODE_DISABLE_AUTOUPDATE is set for OpenCode now"], /markup or code/)
})

test("each string gives NurelCode's extra letter back from its own wording, or keeps its text and says why", () => {
  const code = [
    'a("OpenCode includes free models so you can start immediately.");',
    'b("Updating OpenCode");',
    'c("OpenCode couldn\'t finish connecting to "+PROVIDER+".");',
    'd(`Installing OpenCode ${L.target.version}\\u2026`);',
    'e("Use {highlight}/connect{/highlight} with OpenCode Zen for curated, tested models");',
    'f("Subscribe to OpenCode Go for $10/month.");',
    'g(`  ${t("Continue")}\\x1B[1mopencode -s ${e.sessionID}\\x1B[0m`);',
    'h(["Needs authentication (run: opencode mcp auth ",b,")"]);',
  ].join("\n")
  const pass = brandText(bunExecutable(steady(), [{ name: "chunk-fit.js", code }]))
  assert.deepEqual(brandedTexts(pass), ["NurelCode includes free models so you can start immediately", "Installing runtime ${L.target.version}\\u2026 "])
  const reason = (text) => pass.skipped.find((item) => item.text.includes(text))?.reason
  assert.match(reason("Updating OpenCode"), /no room/)
  assert.match(reason("finish connecting to"), /spaces before the text that follows/)
  assert.match(reason("OpenCode Zen"), /product/)
  assert.match(reason("OpenCode Go"), /product/)
  assert.match(reason("opencode -s"), /exit hint/)
  assert.match(reason("opencode mcp auth"), /command nurelcode does not take/)
})

test("a string the runtime compares or looks things up by keeps its text", () => {
  const code = [
    'if(m==="Tell OpenCode what to do differently")x();',
    'if(t.startsWith("opencode "))y();',
    'switch(s){case "close OpenCode":break}',
    'var o={"Tell OpenCode what to do differently":1};',
    'var r=e.message.includes("until OpenCode is restarted");',
  ].join("\n")
  const pass = brandText(bunExecutable(steady(), [{ name: "chunk-compare.js", code }]))
  assert.equal(pass.modules.length, 0, JSON.stringify(pass.modules.flatMap((unit) => unit.edits)))
  assert.equal(pass.skipped.filter((item) => /compares or looks things up/.test(item.reason)).length, 5)
})

test("only the runtime's own JavaScript is read: web pages it serves and its prompts keep their text", () => {
  const line = 'var a="Tell OpenCode what to do differently";'
  const pass = brandText(bunExecutable(steady(), [{ name: "page.js", code: line, side: 1, loader: 5 }, { name: "prompt.txt", code: `You are OpenCode. ${line}`, loader: 13 }, { name: "chunk-tui.js", code: line }]))
  assert.deepEqual(pass.modules.map((unit) => unit.name), ["/$bunfs/root/chunk-tui.js"])
})

test("bytes that are no Bun executable, or whose module table does not read, are refused with why", () => {
  assert.throws(() => brandText(Buffer.from("#!/bin/sh\necho 1.2.3\n")), /not a Bun executable/)
  const bytes = bunExecutable(steady(), [{ name: "chunk-tui.js", code: DIALOG }])
  bytes.writeUInt32LE(0xfffffff0, bytes.length - 16 - 32 + 8)
  assert.throws(() => brandText(bytes), /laid out in a way NurelCode cannot read/)
})

test("a branded runtime replaces the pristine one once it runs, and a second pass changes nothing", async (t) => {
  const directory = await temporary(t)
  const binary = path.join(directory, "opencode.exe")
  const state = path.join(directory, "brand.json")
  const pristine = bunExecutable(steady(), [{ name: "chunk-tui.js", code: DIALOG }])
  await writeFile(binary, pristine, { mode: 0o755 })
  // A copy a pass killed part way left behind.
  await writeFile(`${binary}.brand-1.tmp`, pristine)
  const lines = []
  const record = await brandBinary(binary, state, (line) => lines.push(line))
  assert.equal(record.status, "branded", record.reason)
  assert.equal(record.source, createHash("sha256").update(pristine).digest("hex"))
  assert.equal(record.runtime, "1.2.3")
  assert.equal(record.changed.length, 11)
  assert.deepEqual(lines, ["Making the runtime's own text say NurelCode (once per install)…"])
  const branded = await readFile(binary)
  assert.equal(branded.length, pristine.length)
  assert.equal(record.branded, createHash("sha256").update(branded).digest("hex"))
  assert.ok(!branded.includes("until OpenCode is restarted") && branded.includes("until NurelCode restarts"))
  assert.equal((await promisify(execFile)(binary, ["--version"])).stdout.trim(), "1.2.3")
  assert.deepEqual(JSON.parse(await readFile(state, "utf8")), record)
  // The recorded binary is not read again; one rewritten with the same bytes is read and left as it is.
  const before = await stat(binary)
  assert.deepEqual(await brandBinary(binary, state), record)
  await writeFile(binary, branded)
  const again = await brandBinary(binary, state)
  assert.equal(again.status, "branded")
  assert.equal(again.branded, record.branded)
  assert.ok((await readFile(binary)).equals(branded))
  assert.notEqual(again.key, record.key)
  assert.equal(before.size, (await stat(binary)).size)
  assert.deepEqual((await readdir(directory)).sort(), ["brand.json", "opencode.exe"])
})

test("a pass cut off between the swap and its record still knows the branded binary's pristine source", async (t) => {
  const directory = await temporary(t)
  const binary = path.join(directory, "opencode.exe")
  const state = path.join(directory, "brand.json")
  const pristine = bunExecutable(steady(), [{ name: "chunk-tui.js", code: DIALOG }])
  await writeFile(binary, pristine, { mode: 0o755 })
  const record = await brandBinary(binary, state)
  // What brand.json holds once a pass has put the branded binary in place, up to its last write: the
  // swap it recorded before the rename (the binary in place is another file than any record names).
  const swapped = { pending: { rules: record.rules, source: record.source, branded: record.branded, runtime: record.runtime, changed: record.changed, skipped: record.skipped } }
  await writeFile(state, JSON.stringify(swapped))
  await writeFile(binary, await readFile(binary))
  const recovered = await brandBinary(binary, state)
  assert.deepEqual([recovered.status, recovered.source, recovered.branded, recovered.changed.length], ["branded", createHash("sha256").update(pristine).digest("hex"), record.branded, 11],
    "the pristine binary's sha stays the source, never the branded one's")
  assert.equal(JSON.parse(await readFile(state, "utf8")).pending, undefined, "and the record is whole again")
  // With no record at all, a binary that already says NurelCode is known for branded, its source unknown, never its own sha.
  await rm(state)
  await writeFile(binary, await readFile(binary))
  const orphan = await brandBinary(binary, state)
  assert.deepEqual([orphan.status, orphan.source, orphan.branded], ["branded", undefined, record.branded])
  assert.match(orphan.reason, /record is gone/)
})

test("a branded runtime that does not run as the original did is discarded, and the original stays byte for byte", async (t) => {
  const directory = await temporary(t)
  const binary = path.join(directory, "opencode.exe")
  const state = path.join(directory, "brand.json")
  const pristine = bunExecutable(drifting(), [{ name: "chunk-tui.js", code: DIALOG }])
  await writeFile(binary, pristine, { mode: 0o755 })
  const record = await brandBinary(binary, state)
  assert.equal(record.status, "kept")
  assert.match(record.reason, /printed version 9\.9\.9, not 1\.2\.3/)
  assert.deepEqual(record.changed, [])
  assert.ok((await readFile(binary)).equals(pristine))
  assert.deepEqual((await readdir(directory)).sort(), ["brand.json", "opencode.exe"], "the reworded copy is removed")
  // Kept is remembered for this binary: the next launch does not try again until it changes.
  assert.deepEqual(await brandBinary(binary, state), record)
  assert.match(await brandHealth(directory, binary), /^Runtime text: the runtime's own wording \(the reworded runtime printed version 9\.9\.9/)
})

test("a module Node cannot parse keeps its text; the others are still rewritten", async (t) => {
  const directory = await temporary(t)
  const binary = path.join(directory, "opencode.exe")
  await writeFile(binary, bunExecutable(steady(), [{ name: "chunk-odd.js", code: 'var a="Tell OpenCode what to do differently";\nvar b = = 1;' }, { name: "chunk-tui.js", code: DIALOG }]), { mode: 0o755 })
  const record = await brandBinary(binary, path.join(directory, "brand.json"))
  assert.equal(record.status, "branded")
  assert.equal(record.changed.length, 11)
  assert.ok(record.changed.every((item) => item.module === "/$bunfs/root/chunk-tui.js"))
  assert.match(record.skipped.find((item) => item.module === "/$bunfs/root/chunk-odd.js").reason, /did not parse/)
  assert.match(await brandHealth(directory, binary), /^Runtime text: NurelCode \(11 strings\), 1 left/)
})

// A stand-in for npm that installs the pinned runtime's packages, the runtime's being a Bun
// executable with `launcher` and the dialog's text, linked as node_modules/.bin/opencode.
async function brandingNpm(directory, launcher) {
  const npm = path.join(directory, "npm")
  const executable = path.join(directory, "runtime.exe")
  await writeFile(executable, bunExecutable(launcher, [{ name: "chunk-tui.js", code: DIALOG }]), { mode: 0o755 })
  await writeFile(npm, `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path")
const args = process.argv.slice(2)
const prefix = args[args.indexOf("--prefix") + 1]
const specs = args.filter((arg) => /^@?[^@]+@\\d/.test(arg)).map((spec) => [spec.slice(0, spec.lastIndexOf("@")), spec.slice(spec.lastIndexOf("@") + 1)])
for (const [name, version] of specs) {
  fs.mkdirSync(path.join(prefix, "node_modules", name, "bin"), { recursive: true })
  fs.writeFileSync(path.join(prefix, "node_modules", name, "package.json"), JSON.stringify({ name, version, ...name === ${JSON.stringify(RUNTIME.package)} ? { bin: { ${JSON.stringify(RUNTIME.binary)}: "./bin/opencode.exe" } } : {} }))
}
fs.copyFileSync(${JSON.stringify(executable)}, path.join(prefix, "node_modules", ${JSON.stringify(RUNTIME.package)}, "bin", "opencode.exe"))
fs.mkdirSync(path.join(prefix, "node_modules", ".bin"), { recursive: true })
fs.symlinkSync(path.join("..", ${JSON.stringify(RUNTIME.package)}, "bin", "opencode.exe"), path.join(prefix, "node_modules", ".bin", ${JSON.stringify(RUNTIME.binary)}))
const manifest = JSON.parse(fs.readFileSync(path.join(prefix, "package.json"), "utf8"))
fs.writeFileSync(path.join(prefix, "package.json"), JSON.stringify({ ...manifest, dependencies: Object.fromEntries(specs) }))
`, { mode: 0o755 })
  return npm
}

test("an install brands the runtime it pins, and one whose branded runtime would not run installs it as it came", async (t) => {
  const directory = await temporary(t)
  const folder = path.join(directory, "good", "runtime")
  await pinRuntime({ folder, npm: await brandingNpm(path.join(directory), steady(RUNTIME.version)) })
  const record = JSON.parse(await readFile(path.join(folder, "brand.json"), "utf8"))
  assert.equal(record.status, "branded", record.reason)
  assert.equal(record.binary, await realpath(privateBinary(folder)))
  assert.ok((await readFile(privateBinary(folder))).includes("until NurelCode restarts"))
  assert.equal((await promisify(execFile)(privateBinary(folder), ["--version"])).stdout.trim(), RUNTIME.version)

  const kept = path.join(directory, "kept", "runtime")
  await mkdir(path.join(directory, "drift"), { recursive: true })
  await pinRuntime({ folder: kept, npm: await brandingNpm(path.join(directory, "drift"), drifting(RUNTIME.version)) })
  const fallback = JSON.parse(await readFile(path.join(kept, "brand.json"), "utf8"))
  assert.equal(fallback.status, "kept")
  assert.ok((await readFile(privateBinary(kept))).equals(await readFile(path.join(directory, "drift", "runtime.exe"))), "the runtime runs as npm installed it")
  assert.equal((await promisify(execFile)(privateBinary(kept), ["--version"])).stdout.trim(), RUNTIME.version)
})

test("a launch brands a pristine private runtime it finds at the pin", async (t) => {
  const directory = await temporary(t)
  const folder = path.join(directory, "runtime")
  await pinRuntime({ folder, npm: await brandingNpm(directory, steady(RUNTIME.version)) })
  // npm put the pristine binary back (a reinstall outside NurelCode).
  await rm(path.join(folder, "brand.json"))
  await copyFile(path.join(directory, "runtime.exe"), await realpath(privateBinary(folder)))
  const selected = await withRuntimeLaunch(privateBinary(folder), path.join(directory, "version.json"), async (notice, executable) => executable, { folder })
  assert.equal(selected, privateBinary(folder))
  assert.equal(JSON.parse(await readFile(path.join(folder, "brand.json"), "utf8")).status, "branded")
  assert.ok((await readFile(privateBinary(folder))).includes("until NurelCode restarts"))
})

// A runtime install at the pin as npm lays one out in `folder`, its runtime the Bun executable
// `executable`: `name` is the name its package.json carries (setup's installs say nurelcode-runtime).
// `linked` links the runtime's package in from that folder instead, as release gates' trees do.
async function installed(folder, { executable, name, linked } = {}) {
  const packages = [RUNTIME.package, RUNTIME.pluginPackage, RUNTIME.sdkPackage]
  await Promise.all(packages.filter((item) => !(linked && item === RUNTIME.package)).map(async (item) => {
    await mkdir(path.join(folder, "node_modules", item, "bin"), { recursive: true })
    await writeFile(path.join(folder, "node_modules", item, "package.json"), JSON.stringify({ name: item, version: RUNTIME.version, ...item === RUNTIME.package ? { bin: { [RUNTIME.binary]: "./bin/opencode.exe" } } : {} }))
  }))
  if (linked) await symlink(path.join(linked, "node_modules", RUNTIME.package), path.join(folder, "node_modules", RUNTIME.package))
  else await copyFile(executable, path.join(folder, "node_modules", RUNTIME.package, "bin", "opencode.exe"))
  await mkdir(path.join(folder, "node_modules", ".bin"), { recursive: true })
  await symlink(path.join("..", RUNTIME.package, "bin", "opencode.exe"), path.join(folder, "node_modules", ".bin", RUNTIME.binary))
  await writeFile(path.join(folder, "package.json"), JSON.stringify({ ...name ? { name } : {}, dependencies: Object.fromEntries(packages.map((item) => [item, RUNTIME.version])) }))
}

test("a launch through a runtime named outside the private folder (--runtime, NURELCODE_RUNTIME, NURELCODE_OPENCODE) leaves it byte for byte", async (t) => {
  const directory = await temporary(t)
  const pristine = bunExecutable(steady(RUNTIME.version), [{ name: "chunk-tui.js", code: DIALOG }])
  const copy = path.join(directory, "copy", "opencode.exe")
  await mkdir(path.dirname(copy))
  await writeFile(copy, pristine, { mode: 0o755 })
  const folder = path.join(directory, "private", "runtime")
  await installed(folder, { executable: copy, name: "nurelcode-runtime" })
  const own = await readFile(privateBinary(folder))
  for (const executable of [runtimeExecutable(copy), runtimeExecutable(undefined, { NURELCODE_RUNTIME: copy }), runtimeExecutable(undefined, { NURELCODE_OPENCODE: copy })]) {
    assert.equal(await withRuntimeLaunch(executable, path.join(directory, "version.json"), async (notice, selected) => selected, { folder }), copy)
    assert.ok((await readFile(copy)).equals(pristine), `${executable} is left as it was`)
  }
  assert.deepEqual((await readdir(path.dirname(copy))).sort(), ["opencode.exe"])
  assert.ok((await readFile(privateBinary(folder))).equals(own), "a launch that does not run the private runtime does not brand it either")
})

test("only the binary setup installed inside the private folder is branded: a pinned runtime linked in, or a folder setup did not install, stays as it is", async (t) => {
  const directory = await temporary(t)
  const executable = path.join(directory, "runtime.exe")
  const pristine = bunExecutable(steady(RUNTIME.version), [{ name: "chunk-tui.js", code: DIALOG }])
  await writeFile(executable, pristine, { mode: 0o755 })
  // The shared pinned runtime release gates hash, installed as setup would have.
  const shared = path.join(directory, "runtime-pinned")
  await installed(shared, { executable, name: "nurelcode-runtime" })
  const pinned = await realpath(privateBinary(shared))
  const trees = {
    "its runtime package linked to the pinned one": async (folder) => installed(folder, { linked: shared, name: "nurelcode-runtime" }),
    "the folder itself a link to the pinned runtime": async (folder) => symlink(shared, folder),
    "a folder setup did not install": async (folder) => installed(folder, { executable }),
  }
  for (const [what, make] of Object.entries(trees)) {
    const folder = path.join(directory, what.replaceAll(" ", "-"), ".nurel", "runtime")
    await mkdir(path.dirname(folder), { recursive: true })
    await make(folder)
    await withRuntimeLaunch(privateBinary(folder), path.join(directory, "version.json"), async () => {}, { folder })
    await pinRuntime({ folder })
    assert.ok((await readFile(pinned)).equals(pristine), `${what}: the pinned runtime is left byte for byte`)
    assert.ok((await readFile(privateBinary(folder))).equals(pristine), `${what}: not branded`)
    assert.ok(!existsSync(path.join(shared, "brand.json")) && !(await readdir(path.dirname(pinned))).some((name) => name.includes(".brand-")), what)
  }
  // Setup's own copy, a real file inside the private folder, is.
  const own = path.join(directory, "own", ".nurel", "runtime")
  await installed(own, { executable, name: "nurelcode-runtime" })
  await withRuntimeLaunch(privateBinary(own), path.join(directory, "version.json"), async () => {}, { folder: own })
  assert.ok((await readFile(privateBinary(own))).includes("until NurelCode restarts"))
  assert.ok((await readFile(pinned)).equals(pristine))
})

// The real runtime, copied: NURELCODE_TEST_OPENCODE names its binary (or a link to it).
const real = process.env.NURELCODE_TEST_OPENCODE
test("the pinned runtime, branded, still runs and its permission dialog says NurelCode", { skip: !(real && existsSync(real)) && "set NURELCODE_TEST_OPENCODE to the pinned runtime's binary", timeout: 600000 }, async (t) => {
  const directory = await temporary(t)
  const binary = path.join(directory, "opencode.exe")
  await copyFile(await realpath(real), binary)
  const version = (await promisify(execFile)(binary, ["--version"])).stdout
  const record = await brandBinary(binary, path.join(directory, "brand.json"))
  assert.equal(record.status, "branded", record.reason)
  assert.equal((await promisify(execFile)(binary, ["--version"])).stdout, version)
  const bytes = await readFile(binary)
  assert.ok(!bytes.includes("until OpenCode is restarted"), "no permission dialog says OpenCode")
  const rendered = bytes.toString("latin1")
  const preview = rendered.match(/=> 4\*Math\.max\(20,\w+\.width-6\).{1,48}, 4,.{1,600}"gap",0.{1,600}"Click to collapse":"Click to expand"/g)
  assert.equal(preview?.length, 1, "exactly one shell renderer uses four rows and a matching width budget")
  for (const text of ['" until NurelCode restarts.   "', '"This will allow the following patterns until NurelCode restarts   "', "`This will allow ${e.permission} until NurelCode restarts.   `", '"Tell NurelCode what to do instead   "'])
    assert.ok(bytes.includes(text), text)
  const help = await promisify(execFile)(binary, ["upgrade", "--help"])
  assert.match(`${help.stdout}${help.stderr}`, /upgrade to runtime 2 and remove runtime 1/, "the runtime shows the reworded text")
  assert.equal((await brandBinary(binary, path.join(directory, "brand.json"))).branded, record.branded)
})
