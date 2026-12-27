import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { access, copyFile, cp, link, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { withLock } from "../../lock.js"
import { pluginHome } from "../homes.js"
import { PROJECT_FILE } from "./install.js"

// workflow_godot docs: the class reference of the Godot that runs, answered offline so a model never
// guesses a class or browses for it. Exact signatures come from Godot's own dump (godot --doctool
// DIR); a release build leaves its descriptions empty, so they come from the help the editor ships
// in its binary, which a headless editor run writes to its help cache and docs.gd reads out. Every
// run is headless with a scratch HOME in a scratch project, never the caller's, and a self-contained
// Godot builds from a private copy (isolatedGodot), never touching the editor data it shares. Both
// become one compact index in NurelCode's data folder beside the install, <plugin home>/<version>/docs,
// built once per Godot version and again when it is missing or damaged, then held in memory per process.

const FORMAT = 1
const LINES = 40
const WIDTH = 110
const HELP = fileURLToPath(new URL("./docs.gd", import.meta.url))
// The index of each Godot this process has asked, by its executable (with size and time, so a
// replaced build is read again) and data folder: read or built once, then answered from memory.
const LOADED = new Map()
// A kind of query and the kinds of member it covers; enum covers the constants an enum groups.
const COVERS = { method: ["method", "constructor", "annotation"], property: ["property"], signal: ["signal"], constant: ["constant"], enum: ["constant"] }
const TITLES = { constructor: "constructors", method: "methods", annotation: "annotations", property: "properties", signal: "signals", enum: "enums", constant: "constants" }
const STOP = new Set("a an and are as at by do does for from get how i in is it of on or set the to use what when with".split(" "))

/**
 * One docs query about godot (findGodot's): { answer, index? }, answer the lines a model
 * reads and index how a first call built it. query is a class, Class.member or words; kind (class,
 * method, property, signal, constant or enum) narrows it. run(argv, { project }) runs this Godot
 * headless with a scratch HOME (./run.js runInGodot) and scratch is the call's own folder; env
 * places NurelCode's data folder. godot3 maps Godot 3 class names to their Godot 4 forms.
 */
export async function godotDocs({ godot, query, kind, run, scratch, env = process.env, godot3 = {} }) {
  const loaded = await loadIndex({ godot, run, scratch, env })
  return { answer: answer(loaded.reference, query, kind, godot3).join("\n"),
    ...(loaded.built ? { index: `built from ${loaded.reference.label}'s own reference in ${loaded.built.seconds} s: ${loaded.built.classes} classes, ${loaded.built.megabytes} MB${loaded.built.missing ? `, without descriptions (${loaded.built.missing})` : ""}` } : {}) }
}

async function loadIndex({ godot, run, scratch, env }) {
  const binary = await stat(godot.executable)
  const key = [godot.executable, binary.size, binary.mtimeMs, pluginHome("godot", env)].join("\0")
  if (!LOADED.has(key)) LOADED.set(key, readOrBuild({ godot, run, scratch, env }).then((loaded) => {
    LOADED.set(key, Promise.resolve({ reference: loaded.reference }))
    return loaded
  }, (error) => {
    LOADED.delete(key)
    throw error
  }))
  return LOADED.get(key)
}

// The index of this Godot's version from its docs folder, else built under that folder's lock (and
// read again once the lock is held, since another process may have built it meanwhile) by a private
// copy of Godot in that folder, removed afterwards. --version, which reads no editor data, asks the
// Godot itself.
async function readOrBuild({ godot, run, scratch, env }) {
  // Commands run in a canonical folder, and the system scratch folder may sit behind a link.
  const project = path.join(await realpath(scratch), "docs-project")
  await mkdir(project, { recursive: true })
  await writeFile(path.join(project, PROJECT_FILE), "config_version=5\n")
  const reported = await run(["--version"], { project })
  const version = /^(\d+\.\d+(?:\.\d+)?)(?:\.\S+)?$/m.exec(reported.stdout ?? "")
  if (!version) throw new Error(`${godot.label} did not report its version (godot --version), so its reference cannot be read`)
  const folder = path.join(pluginHome("godot", env), version[1], "docs")
  const file = path.join(folder, "index.json")
  const cached = await readIndex(file, version[0])
  if (cached) return { reference: prepare(cached) }
  await mkdir(folder, { recursive: true })
  return withLock(path.join(folder, "build"), async () => {
    const again = await readIndex(file, version[0])
    if (again) return { reference: prepare(again) }
    // A copy left by a build whose process died goes first: the lock is this build's alone.
    await Promise.all((await readdir(folder)).filter((name) => name.startsWith("godot-")).map((name) => rm(path.join(folder, name), { recursive: true, force: true })))
    const copy = path.join(folder, `godot-${process.pid}-${randomUUID().slice(0, 8)}`)
    const isolated = await isolatedGodot(godot, copy)
    return buildIndex({ godot: isolated, run: (argv, options) => run(argv, { ...options, godot: isolated }), project, scratch, version: version[0], file })
      .finally(() => rm(copy, { recursive: true, force: true }))
  }, { timeoutMs: 10 * 60000, operation: "godot docs" })
}

// A self-contained Godot (_sc_ or ._sc_ beside it, on macOS beside its .app, the only place 4.7
// looks: no flag or variable moves its editor data, and it ignores HOME) keeps its settings and help
// cache in editor_data there, shared with every check and import running now; --doctool deletes that
// help cache and an editor run rewrites it. So the build runs a copy of it in folder with its own
// _sc_, its editor data private: a macOS app cloned whole (copy-on-write on APFS), any other
// executable linked, else cloned or copied. Another Godot keeps its data under the scratch HOME and
// runs as it is.
async function isolatedGodot(godot, folder) {
  const bundle = /^(.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(godot.executable)?.[1]
  const beside = bundle ? path.dirname(bundle) : path.dirname(godot.executable)
  const marked = await Promise.all(["_sc_", "._sc_"].map((name) => access(path.join(beside, name)).then(() => true, () => false)))
  if (!marked.some(Boolean)) return godot
  await mkdir(folder, { recursive: true })
  const copied = path.join(folder, path.basename(bundle ?? godot.executable))
  if (bundle) await cp(bundle, copied, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE })
  else await link(godot.executable, copied).catch(() => copyFile(godot.executable, copied, constants.COPYFILE_FICLONE))
  await writeFile(path.join(folder, "_sc_"), "")
  return { ...godot, executable: path.join(folder, path.relative(beside, godot.executable)) }
}

// The cached index when it reads whole and is this version's; a damaged or other one is undefined,
// so it is built again. Whole means every class and member has the fields prepare and answer read.
async function readIndex(file, version) {
  const index = await readFile(file, "utf8").then((text) => JSON.parse(text)).catch(() => undefined)
  const text = (value) => value === undefined || typeof value === "string"
  const member = (item) => typeof item?.kind === "string" && typeof item.name === "string" && typeof item.signature === "string" && text(item.enum) && text(item.about) && text(item.deprecated)
  const whole = index?.format === FORMAT && index.version === version && index.classes && typeof index.classes === "object" && Object.keys(index.classes).length > 0
    && Object.values(index.classes).every((item) => item && typeof item === "object" && text(item.inherits) && text(item.brief) && text(item.keywords) && text(item.deprecated)
      && Array.isArray(item.members) && item.members.every(member))
  return whole ? index : undefined
}

// Godot's dump read into the index with the help's descriptions, written whole or not at all.
async function buildIndex({ godot, run, project, scratch, version, file }) {
  const started = Date.now()
  const dump = path.join(scratch, "doctool")
  await mkdir(dump)
  const dumped = await run(["--doctool", dump], { project })
  const files = (await readdir(dump, { recursive: true })).filter((name) => name.endsWith(".xml"))
  // --doctool exits 0 even when it wrote nothing, so the files decide.
  if (!files.length) throw new Error(`${godot.label} wrote no class reference with --doctool${dumped.timedOut ? " before its time limit" : ""}: ${`${dumped.stderr ?? ""}`.trim().split("\n").slice(-3).join(" ") || `exit code ${dumped.code}`}`)
  const help = await helpText({ godot, run, project, scratch }).catch((error) => ({ error: error.message }))
  const parsed = (await Promise.all(files.map(async (name) => parseClass(await readFile(path.join(dump, name), "utf8"))))).filter(Boolean)
  const classes = Object.fromEntries(parsed.map((item) => [item.name, describe(item, help.classes?.[item.name])]))
  const seconds = Math.round((Date.now() - started) / 100) / 10
  const index = { format: FORMAT, version, built: new Date().toISOString(), seconds, ...(help.error ? { descriptions: help.error } : {}), classes }
  const text = JSON.stringify(index)
  await writeFile(`${file}.${process.pid}`, text)
  await rename(`${file}.${process.pid}`, file)
  return { reference: prepare(index), built: { seconds, classes: parsed.length, megabytes: (text.length / 1024 / 1024).toFixed(1), missing: help.error } }
}

// The editor's help: a headless editor run on the scratch project writes its help cache where its
// editor data lives, under the scratch HOME or, for a self-contained Godot (_sc_), in editor_data
// beside it (on macOS beside its .app); docs.gd reads the newest such cache.
async function helpText({ godot, run, project, scratch }) {
  await run(["--editor", "--quit"], { project })
  const beside = path.dirname(godot.executable)
  const folders = [scratch, path.join(beside, "editor_data", "cache"), path.resolve(beside, "..", "..", "..", "editor_data", "cache")]
  const caches = (await Promise.all(folders.map(async (folder) => (await readdir(folder, { recursive: true }).catch(() => []))
    .filter((name) => /^editor_doc_cache.*\.res$/.test(path.basename(name))).map((name) => path.join(folder, name))))).flat()
  if (!caches.length) throw new Error("the editor wrote no help cache")
  const times = await Promise.all(caches.map(async (cache) => (await stat(cache)).mtimeMs))
  const out = path.join(scratch, "help.json")
  const ran = await run(["--script", HELP, "--", caches[times.indexOf(Math.max(...times))], out], { project })
  const classes = await readFile(out, "utf8").then((text) => JSON.parse(text)).catch(() => undefined)
  if (!classes || typeof classes !== "object" || !Object.keys(classes).length) throw new Error(`docs.gd read no descriptions from the help cache${ran.passed ? "" : ` (exit code ${ran.code})`}`)
  return { classes }
}

/**
 * One class of Godot's XML reference (--doctool, doc/class.xsd) as { name, inherits, members }, each
 * member { kind, name, signature } with enum for an enum's constant; undefined when it is no class.
 * Overridden properties (a base's property with this class's default) stay with their base.
 */
export function parseClass(xml) {
  const head = /<class\s([^>]*)>/.exec(xml)
  if (!head) return
  const attrs = xmlAttributes(head[1])
  if (!attrs.name) return
  const entries = (tag) => [...xml.matchAll(new RegExp(`<${tag}\\s([^>]*?)\\s*(?:/>|>([\\s\\S]*?)</${tag}>)`, "g"))].map((match) => ({ attrs: xmlAttributes(match[1]), body: match[2] ?? "" }))
  const typed = (item) => item.enum ?? item.type ?? "Variant"
  const call = (entry, { result = true } = {}) => {
    const qualifiers = (entry.attrs.qualifiers ?? "").split(" ").filter(Boolean)
    const params = [...entry.body.matchAll(/<param\s([^>]*?)\s*\/>/g)].map((match) => xmlAttributes(match[1])).sort((a, b) => Number(a.index) - Number(b.index))
      .map((param) => `${param.name}: ${typed(param)}${param.default === undefined ? "" : ` = ${param.default}`}`)
    const returned = xmlAttributes(/<return\s([^>]*?)\s*\/>/.exec(entry.body)?.[1] ?? "")
    // Qualifiers follow the arguments as Godot's reference puts them: get_peer(peer_id: int) const -> WebSocketPeer.
    return `${entry.attrs.name}(${[...params, ...qualifiers.includes("vararg") ? ["..."] : []].join(", ")})${qualifiers.filter((item) => ["const", "static", "virtual"].includes(item)).map((item) => ` ${item}`).join("")}`
      + `${result ? ` -> ${typed(returned)}` : ""}`
  }
  return { name: attrs.name, inherits: attrs.inherits, members: [
    ...entries("constructor").map((entry) => ({ kind: "constructor", name: entry.attrs.name, signature: call(entry, { result: false }) })),
    ...entries("method").map((entry) => ({ kind: "method", name: entry.attrs.name, signature: call(entry) })),
    ...entries("annotation").map((entry) => ({ kind: "annotation", name: entry.attrs.name, signature: call(entry, { result: false }) })),
    ...entries("member").filter((entry) => !entry.attrs.overrides)
      .map((entry) => ({ kind: "property", name: entry.attrs.name, signature: `${entry.attrs.name}: ${typed(entry.attrs)}${entry.attrs.default === undefined ? "" : ` = ${entry.attrs.default}`}` })),
    ...entries("signal").map((entry) => ({ kind: "signal", name: entry.attrs.name, signature: call(entry, { result: false }) })),
    ...entries("constant").map((entry) => ({ kind: "constant", name: entry.attrs.name, signature: `${entry.attrs.name} = ${entry.attrs.value}`, ...(entry.attrs.enum ? { enum: entry.attrs.enum } : {}) })),
  ] }
}

// A class of the index: its signatures with the help's brief description, keywords, deprecations and
// the first sentence of each member's description, where the help has them.
function describe(item, help) {
  const deprecated = (value) => value === null || value === undefined ? {} : { deprecated: sentence(value) || "yes" }
  return { ...(item.inherits ? { inherits: item.inherits } : {}), ...(help?.brief ? { brief: sentence(help.brief) } : {}),
    ...(help?.keywords ? { keywords: help.keywords } : {}), ...deprecated(help?.deprecated),
    members: item.members.map((member) => {
      const text = help?.members?.[member.name]
      return { ...member, ...(sentence(text?.[0]) ? { about: sentence(text[0]) } : {}), ...deprecated(text?.[1]) }
    }) }
}

// The index made ready to query: the label, classes found by any case, the inheritance chain and
// every member by its name and enum name.
function prepare(index) {
  const names = Object.keys(index.classes)
  const byLower = new Map(names.map((name) => [name.toLowerCase(), name]))
  const byMember = names.reduce((all, owner) => {
    index.classes[owner].members.forEach((member) => [member.name, member.enum].filter(Boolean).forEach((name) => {
      const key = name.toLowerCase()
      if (!all.has(key)) all.set(key, [])
      if (!all.get(key).some((hit) => hit.owner === owner && hit.member.name === member.name)) all.get(key).push({ owner, member })
    }))
    return all
  }, new Map())
  const chain = (name) => {
    const seen = [name]
    while (index.classes[seen.at(-1)]?.inherits && !seen.includes(index.classes[seen.at(-1)].inherits) && seen.length < 32) seen.push(index.classes[seen.at(-1)].inherits)
    return seen
  }
  return { version: index.version, label: `Godot ${/^\d+\.\d+(?:\.\d+)?/.exec(index.version)[0]}`, classes: index.classes, names, byLower, byMember, chain }
}

/** The lines answering query (and kind) from a prepared reference, at most LINES of them. */
function answer(reference, query, kind, godot3) {
  const text = query.trim().replace(/\(.*$/s, "").replace("::", ".").trim()
  const dotted = /^(@?\w+)\.(@?\w+)$/.exec(text)
  const lines = dotted ? memberAnswer(reference, dotted[1], dotted[2], kind, godot3)
    : /^@?\w+$/.test(text) ? nameAnswer(reference, text, kind, godot3)
    : searchAnswer(reference, query.trim(), kind)
  return lines.length > LINES ? [...lines.slice(0, LINES - 1), "… (cut at 40 lines: ask for a Class.member or a kind)"] : lines
}

// A bare name: the class, else the members of that name in any class, else the closest real names.
function nameAnswer(reference, name, kind, godot3) {
  const owner = reference.byLower.get(name.toLowerCase())
  if (owner && (!kind || kind === "class")) return classAnswer(reference, owner)
  if (owner) return classAnswer(reference, owner, kind)
  const hits = membersNamed(reference, name, kind)
  if (hits.length) return memberLines(reference, hits, name)
  if (kind === "class" || /^[A-Z@]/.test(name)) return missingClass(reference, name, godot3)
  const near = closest(name, [...new Set([...reference.byMember.values()].flat().filter((hit) => !kind || COVERS[kind]?.includes(hit.member.kind)).map((hit) => hit.member.name))])
  return [`no class or ${kind ?? "member"} ${name} in ${reference.label}${near.length ? "; closest: " : ""}${near.map((item) => `${item} (${membersNamed(reference, item, kind).slice(0, 3).map((hit) => hit.owner).join(", ")})`).join(", ")}`]
}

// Class.member: the member in the class or the nearest base that has it, else why not and the
// closest real names.
function memberAnswer(reference, className, name, kind, godot3) {
  const owner = reference.byLower.get(className.toLowerCase())
  if (!owner) {
    const elsewhere = membersNamed(reference, name, kind)
    return [...missingClass(reference, className, godot3), ...elsewhere.length ? [`${name} is in ${elsewhere.slice(0, 8).map((hit) => hit.owner).join(", ")}${elsewhere.length > 8 ? ", …" : ""}`] : []]
  }
  const chain = reference.chain(owner)
  const wanted = name.replace(/^@/, "").toLowerCase()
  const hits = chain.flatMap((base) => (reference.classes[base]?.members ?? [])
    .filter((member) => (!kind || COVERS[kind]?.includes(member.kind)) && [member.name, member.enum].some((item) => item?.replace(/^@/, "").toLowerCase() === wanted))
    .map((member) => ({ owner: base, member })))
  if (hits.length) {
    const nearest = hits.filter((hit) => hit.owner === hits[0].owner)
    return memberLines(reference, nearest, name, nearest[0].owner === owner ? "" : `${owner} inherits it from ${nearest[0].owner} (${chain.join(" < ")}):`)
  }
  // A member of another kind than asked is that member, said so.
  const unkind = kind ? memberAnswer(reference, className, name, undefined, godot3) : []
  if (kind && !unkind[0].startsWith("no ")) return [`${owner}.${name} is no ${kind}:`, ...unkind]
  const near = closest(name, [...new Set(chain.flatMap((base) => reference.classes[base]?.members ?? []).filter((member) => !kind || COVERS[kind]?.includes(member.kind)).map((member) => member.name))])
  return [`no ${kind ?? "member"} ${name} in ${owner} or its bases (${chain.join(" < ")}) in ${reference.label}`, ...near.length ? [`closest: ${near.join(", ")}`] : []]
}

// Members as lines: owner.signature, then the first sentence of its description and its deprecation
// when there are few; the constants found by their enum's name as that enum's one line.
function memberLines(reference, hits, name, note) {
  const wanted = name.replace(/^@/, "").toLowerCase()
  const byEnum = (hit) => hit.member.enum && hit.member.name.replace(/^@/, "").toLowerCase() !== wanted
  const enums = [...new Map(hits.filter(byEnum).map((hit) => [`${hit.owner}.${hit.member.enum}`, hit])).values()]
  const single = hits.filter((hit) => !byEnum(hit))
  const detail = single.length <= 4
  return [...note ? [note] : [], ...single.length > 1 ? [`${single.length} members named ${name} in ${reference.label}:`] : [],
    ...enums.map((hit) => enumLine(reference, hit.owner, hit.member.enum)),
    ...single.slice(0, 24).flatMap((hit) => [`${hit.owner}.${hit.member.signature}  [${hit.member.kind}${hit.member.enum ? ` of enum ${hit.member.enum}` : ""}]`,
      ...detail && hit.member.about ? [`  ${hit.member.about}`] : [], ...hit.member.deprecated ? [`  deprecated: ${hit.member.deprecated}`] : []]),
    ...single.length > 24 ? [`… and ${single.length - 24} more`] : []]
}

// A class: its chain, brief description, then its own members by kind (only kind's when given),
// with exact signatures when they fit in LINES and by name when they do not.
function classAnswer(reference, owner, kind) {
  const item = reference.classes[owner]
  const kinds = kind ? COVERS[kind] : ["constructor", "method", "annotation", "property", "signal", "constant"]
  const members = item.members.filter((member) => kinds.includes(member.kind))
  const enums = [...new Set(members.filter((member) => member.enum).map((member) => member.enum))]
  const sections = [...["constructor", "method", "annotation", "property", "signal"].map((section) => ({ title: TITLES[section], items: members.filter((member) => member.kind === section) }))
    .map((section) => ({ ...section, lines: section.items.map((member) => `${member.signature}${member.deprecated ? "  (deprecated)" : ""}`), names: section.items.map((member) => member.name) })),
  { title: TITLES.enum, lines: enums.map((name) => enumLine(reference, owner, name).replace(`${owner}.`, "")), names: enums },
  ...kind === "enum" ? [] : [{ title: TITLES.constant, items: members.filter((member) => member.kind === "constant" && !member.enum) }].map((section) => ({ ...section, lines: section.items.map((member) => member.signature), names: section.items.map((member) => member.name) }))]
    .filter((section) => section.lines.length)
  const head = [`class ${reference.chain(owner).join(" < ")}  (${reference.label})`, ...item.brief ? [item.brief] : [], ...item.deprecated ? [`deprecated: ${item.deprecated}`] : []]
  const full = sections.flatMap((section) => [`${section.title} (${section.lines.length}):`, ...section.lines.map((line) => `  ${line}`)])
  if (!sections.length) return [...head, kind ? `no ${TITLES[kind]} of its own; its bases may have some: ask ${owner}.name` : "no members of its own"]
  if (head.length + full.length <= LINES) return [...head, ...full]
  // Too many for signatures: names, each kind's share of the lines in proportion to its length.
  const wrapped = sections.map((section) => wrap(`${section.title} (${section.names.length}): `, [...new Set(section.names)]))
  const room = LINES - head.length - 1
  const total = wrapped.reduce((sum, lines) => sum + lines.length, 0)
  const cut = (lines, count) => lines.length <= count ? lines : [...lines.slice(0, count - 1), `${lines[count - 1].replace(/,$/, "")} …`]
  return [...head, ...wrapped.flatMap((lines) => total <= room ? lines : cut(lines, Math.max(2, Math.floor(lines.length * room / total)))), `Ask ${owner}.name for an exact signature, or a kind for one kind.`]
}

// One enum as a line: owner.Enum: NAME = value, …, cut when long.
function enumLine(reference, owner, name) {
  const values = reference.classes[owner].members.filter((member) => member.enum === name).map((member) => member.signature)
  const line = `enum ${owner}.${name}: ${values.join(", ")}`
  return line.length > 400 ? `${line.slice(0, 397)}…` : line
}

function membersNamed(reference, name, kind) {
  const wanted = name.toLowerCase()
  return [...reference.byMember.get(wanted) ?? [], ...wanted.startsWith("@") ? [] : reference.byMember.get(`@${wanted}`) ?? []]
    .filter((hit) => !kind || COVERS[kind]?.includes(hit.member.kind))
    // GDScript's built-ins first: they are what a bare name in a script calls.
    .sort((a, b) => Number(b.owner.startsWith("@")) - Number(a.owner.startsWith("@")))
}

function missingClass(reference, name, godot3) {
  const near = closest(name, reference.names)
  return [`no class ${name} in ${reference.label}${godot3[name] ? `: ${name} is Godot 3, Godot 4 has ${godot3[name]}` : ""}${near.length ? `; closest: ${near.join(", ")}` : ""}`]
}

// Words: the classes whose name, keywords or brief description hold them, a rare word counting for
// more than a common one, then the members whose name or description hold every word.
function searchAnswer(reference, query, kind) {
  const words = [...new Set(query.toLowerCase().split(/[^a-z0-9@_]+/).filter((word) => word.length > 1 && !STOP.has(word)))]
  if (!words.length) return [`Ask for a Godot class, a Class.member or a few words; "${query}" holds none.`]
  const starts = words.map((word) => new RegExp(`\\b${word}`))
  const table = kind && kind !== "class" ? [] : reference.names.map((name) => ({ name, hits: words.map((word, index) => name.toLowerCase().includes(word) ? 3
    : reference.classes[name].keywords?.toLowerCase().includes(word) ? 2 : starts[index].test(reference.classes[name].brief?.toLowerCase() ?? "") ? 1 : 0) }))
  const rarity = words.map((_, index) => Math.log(1 + reference.names.length / Math.max(1, table.filter((row) => row.hits[index]).length)))
  const classes = table.map((row) => ({ name: row.name, score: row.hits.reduce((sum, hit, index) => sum + hit * rarity[index], 0) }))
    .filter((hit) => hit.score > 0).sort((a, b) => b.score - a.score || a.name.length - b.name.length).slice(0, kind ? 20 : 10)
  const members = kind === "class" ? [] : [...reference.byMember.values()].flat().filter((hit) => !kind || COVERS[kind]?.includes(hit.member.kind)).map((hit) => {
    const named = hit.member.name.toLowerCase()
    const about = hit.member.about?.toLowerCase() ?? ""
    const scores = words.map((word, index) => named.includes(word) ? 2 : starts[index].test(about) ? 1 : 0)
    return { ...hit, score: scores.every(Boolean) ? scores.reduce((sum, value) => sum + value, 0) : 0 }
  }).filter((hit) => hit.score > 0).sort((a, b) => b.score - a.score || a.member.name.length - b.member.name.length || a.owner.length - b.owner.length).slice(0, kind ? 20 : 8)
  const near = classes.length || members.length ? [] : closest(words.join(""), reference.names)
  if (!classes.length && !members.length) return [`nothing in ${reference.label} matches "${query}"${near.length ? `; closest classes: ${near.join(", ")}` : ""}; try fewer or other words, or a class name`]
  return [...classes.length ? [`classes in ${reference.label} for "${query}":`, ...classes.map((hit) => `  ${hit.name}${reference.classes[hit.name].inherits ? ` < ${reference.classes[hit.name].inherits}` : ""}${reference.classes[hit.name].brief ? `: ${reference.classes[hit.name].brief}` : ""}`)] : [],
    ...members.length ? ["members:", ...members.map((hit) => `  ${hit.owner}.${hit.member.signature}`)] : []]
}

// The real names closest to name: the words they share (WebSocketMultiplayerServer and
// WebSocketMultiplayerPeer share web, socket and multiplayer), the leading words most of all, since a
// guess usually extends a real name, and how few letters differ. Names far behind the best are noise
// and left out.
function closest(name, candidates, count = 6) {
  const words = nameWords(name)
  const lower = name.replace(/^@/, "").toLowerCase()
  const ranked = candidates.map((candidate) => {
    const theirs = nameWords(candidate)
    const shared = words.filter((word) => theirs.includes(word)).length
    const leading = words.findIndex((word, index) => word !== theirs[index])
    const plain = candidate.replace(/^@/, "").toLowerCase()
    const near = 1 - distance(lower, plain) / Math.max(lower.length, plain.length)
    return { candidate, score: 0.6 * (2 * shared / (words.length + theirs.length)) + 0.4 * near + 0.2 * (leading < 0 ? words.length : leading) / words.length
      + (plain.includes(lower) || lower.includes(plain) ? 0.1 : 0) }
  }).sort((a, b) => b.score - a.score || a.candidate.length - b.candidate.length).slice(0, count)
  return ranked.filter((item) => item.score >= Math.max(0.2, ranked[0]?.score * 0.3)).map((item) => item.candidate)
}

// A name's words in lower case: CamelCase, snake_case and acronyms split (TCPServer: tcp, server).
function nameWords(name) {
  return name.replace(/^@/, "").split(/_|(?<=[a-z])(?=[A-Z0-9])|(?<=[A-Z])(?=[A-Z][a-z])|(?<=[0-9])(?=[A-Z][a-z])/).filter(Boolean).map((word) => word.toLowerCase())
}

// Levenshtein distance in two rows. Loops, not array methods: a lowercase name is compared with every
// member name Godot has (some 15,000), and this keeps that within a few milliseconds.
function distance(a, b) {
  const rows = [Uint16Array.from({ length: b.length + 1 }, (_, index) => index), new Uint16Array(b.length + 1)]
  for (let i = 1; i <= a.length; i++) {
    const [previous, row] = [rows[(i - 1) % 2], rows[i % 2]]
    row[0] = i
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
  }
  return rows[a.length % 2][b.length]
}

// Names after a title, wrapped at WIDTH characters.
function wrap(title, names) {
  return names.reduce((lines, name, index) => {
    const piece = `${name}${index < names.length - 1 ? "," : ""}`
    if (`${lines.at(-1)} ${piece}`.length > WIDTH && lines.at(-1).trim()) return [...lines, `  ${piece}`]
    return [...lines.slice(0, -1), `${lines.at(-1)}${lines.at(-1).endsWith(" ") ? "" : " "}${piece}`]
  }, [title])
}

// The first sentence of a description in Godot's BBCode, as plain text of at most 220 characters.
function sentence(text) {
  // [lb] and [rb] are literal brackets (Array[lb]int[rb]), kept aside until the tags are gone.
  const plain = String(text ?? "").replaceAll("[lb]", "\u0001").replaceAll("[rb]", "\u0002").replace(/\[codeblocks?\][\s\S]*?\[\/codeblocks?\]/g, "").replace(/\[url=[^\]]*\]([^[]*)\[\/url\]/g, "$1")
    .replace(/\[(?:param|member|method|signal|constant|enum|annotation|theme_item|operator|constructor) ([^\]]+)\]/g, "$1").replace(/\[\/?(?:b|i|u|s|code|kbd|br|center|color[^\]]*|font[^\]]*)\]/g, "")
    .replace(/\[([@A-Za-z_][\w.]*)\]/g, "$1").replaceAll("\u0001", "[").replaceAll("\u0002", "]").replace(/\s+/g, " ").trim()
  const first = /^(.+?(?<!\b(?:e\.g|i\.e|etc|vs))[.!?])(?=\s+[A-Z[(]|$)/.exec(plain)?.[1] ?? plain
  return first.length > 220 ? `${first.slice(0, 219)}…` : first
}

// A tag's attributes, their XML entities decoded.
function xmlAttributes(text) {
  const entities = { quot: "\"", apos: "'", lt: "<", gt: ">", amp: "&" }
  return Object.fromEntries([...text.matchAll(/([\w:]+)="([^"]*)"/g)].map((match) => [match[1],
    match[2].replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, name) => name.startsWith("#") ? String.fromCodePoint(Number(name.startsWith("#x") || name.startsWith("#X") ? `0x${name.slice(2)}` : name.slice(1))) : entities[name] ?? all)]))
}
