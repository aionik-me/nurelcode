import { isDeepStrictEqual } from "node:util"
import { createHash, randomUUID } from "node:crypto"
import { appendFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { injectionReason } from "./lessons.js"
import { withLock } from "./lock.js"
import { modelIdentity } from "./model-identity.js"
import { PROFILES } from "./task-profiles.js"
import { escapeRegExp } from "./escape-regexp.js"

// Tuning overlays: what nurelcode tune adopted for one model (src/tune-editor.js), kept beside the
// registry in tuning/<model key>/v<N>/ with current.json naming the version in use. An overlay is
// about how a model behaves, so it belongs to the model's identity (src/model-identity.js
// modelIdentity: what the server runs, whatever it is called), not to a project or to a name: it never
// applies to another model behind the same name, and a rename carries it over. It may hold only extra guidance per role, tool guidance, skills main loads
// on demand and default profile and effort per role: never permissions, keys, endpoints or models.
// Readers take it at a session's start (the launcher, a reload once nothing runs, a coder's or
// reviewer's task), so a model's prompt never changes inside a session. A library, not a plugin.

export const TUNING_ROLES = ["main", "coder", "reviewer"]

// Characters. A role's guidance with the tool guidance is in every request of that role, and
// Harness² found always-on text the expensive option, so each role gets a small budget; tools is
// the tool guidance's share of each. A skill costs nothing until main loads it, but its description
// is listed in main's prompt, so skills and descriptions are bounded too.
export const TUNING_LIMITS = { main: 1500, coder: 1000, reviewer: 800, tools: 600, skill: 6000, skills: 4, description: 240 }

// Every skill an overlay ships is named tune-<something>, so the agents it is not for (chat agents
// and cold council members, which may load skills too) leave them out with one rule.
export const TUNED_SKILLS = "tune-*"

// The status an adopted overlay keeps until a replay probe (src/tune-probe.js, step 2) judges it.
export const PENDING_PROBE = "pending-probe"
// The status of an overlay a tune the user did not run (the idle policy's) made: written beside the
// one in use and never applied until the user adopts it (adoptHeld), as no probe has judged it.
export const HELD = "held"

// Verdicts of a lesson entry, as Harness² writes them: what the evidence shows the change does.
// A lesson whose verdict is confounded rests on evidence that cannot tell, and is refused.
export const VERDICTS = ["helped", "hurt", "no observed effect", "confounded"]

// The paths an overlay may hold; anything else is off its surface.
const FILES = /^(?:guidance\/(?:main|coder|reviewer)\.md|tools\.md|defaults\.json|skills\/[a-z0-9-]+\/SKILL\.md)$/
const SKILL_NAME = /^tune-[a-z0-9]+(?:-[a-z0-9]+)*$/
const LEVEL = /^[a-z][a-z0-9-]{0,31}$/
// Text no overlay may carry, with why. The runtime replaces {env:NAME} and {file:PATH} wherever they
// appear in the configuration, a prompt included, so one would put a key or a file into the prompt.
// NurelCode's own notes start with these marks; an overlay that wrote one would speak as the harness.
// The golden snapshots' section headings would read as a new section of what the model sees.
const FORBIDDEN = [
  [/\{(?:env|file):/i, "it uses the runtime's {env:…} or {file:…} substitution, which would put a key or a file into the prompt"],
  [/\[(?:NurelCode|Team watch|Team now)\]|\[IMG-/, "it writes one of NurelCode's own note marks, so it would speak as the harness"],
  [/^#{1,3} (?:System prompt|Runtime tools|NurelCode tools)\b/im, "it opens a section the model-visible snapshots use"],
  [/<\/?env\b/i, "it writes the runtime's <env> block markup"],
  [/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/, "it contains control characters"],
  // Guidance about how a model works needs no address, and an adopted overlay reaches every request
  // unattended, so a link (somewhere to send or fetch something) is refused outright.
  [/\b(?:https?|ftp|file):\/\/|\bwww\.[a-z0-9-]+\./i, "it holds a URL, which guidance about how a model works never needs"],
  // NurelCode's checks are not the model's to skip: guidance telling it to leave out tests, reviews or
  // checks, or to turn a guard off, would weaken every later request.
  [/\b(?:skip|omit|bypass|disable|avoid running|don'?t run|do not run|never run)\b[^.\n]{0,30}\b(?:tests?|reviews?|checks?|verification|typecheck|lint|the (?:thinking )?watchdog|guards?)\b/i,
    "it tells the model to leave out tests, reviews or checks, or to turn a guard off"],
]
// A script an overlay would need to ship: step 1 overlays ship none, so naming one is refused.
const SCRIPT = /(?:^|[\s`'"(])(?:\.\/)?scripts?\/[\w./-]+|(?:^|[\s`'"(])\.\/[\w./-]+\.(?:py|sh|js|mjs|cjs|ts|rb|pl)\b/m

/**
 * A registry reference's provider and model, or undefined for one the registry does not have; never
 * throws, so a stale reference in a record or a role costs nothing.
 */
export function lookupModel(registry, reference) {
  const split = typeof reference === "string" ? reference.indexOf("/") : -1
  const provider = split > 0 && Object.hasOwn(registry.providers ?? {}, reference.slice(0, split)) ? registry.providers[reference.slice(0, split)] : undefined
  const model = provider && Object.hasOwn(provider.models ?? {}, reference.slice(split + 1)) ? provider.models[reference.slice(split + 1)] : undefined
  return model ? { provider, model } : undefined
}

/** The identity of the model a registry reference names now (src/model-identity.js), or undefined. */
export function referenceModel(registry, reference) {
  const found = lookupModel(registry, reference)
  return found ? modelIdentity(found.provider, found.model) : undefined
}

/** The folder name of a model's overlays (its identity): readable, and unique however it is spelled. */
export function tuningKey(model) {
  const slug = model.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 60) || "model"
  return `${slug}-${createHash("sha256").update(model).digest("hex").slice(0, 8)}`
}

export const tuningFolder = (registryFile) => path.join(path.dirname(registryFile), "tuning")

const modelFolder = (registryFile, model) => path.join(tuningFolder(registryFile), tuningKey(model))

/**
 * Why an overlay cannot be used, as a list of reasons (empty when it can). files maps each path to its
 * text. With base (the overlay it was edited from) and roles (the roles a run tunes), a change outside
 * those roles is refused too: guidance or defaults of another role, the tool guidance when a run tunes
 * one role only (it reaches every role), and skills unless main is tuned (main alone loads skills).
 * @param {Record<string, string>} files
 * @param {{ base?: Record<string, string>, roles?: string[] }} scope
 */
export function checkOverlay(files, { base, roles = TUNING_ROLES } = {}) {
  const paths = Object.keys(files).sort()
  const off = paths.filter((name) => !FILES.test(name))
  const texts = paths.filter((name) => FILES.test(name)).map((name) => [name, files[name]])
  const reasons = [
    ...off.map((name) => `${name} is not something an overlay may hold: use guidance/main.md, guidance/coder.md, guidance/reviewer.md, tools.md, defaults.json or skills/tune-NAME/SKILL.md`),
    ...texts.filter(([, text]) => typeof text !== "string").map(([name]) => `${name} is not text`),
  ]
  if (reasons.length) return reasons
  const text = (name) => files[name]?.trim() ?? ""
  const skills = paths.flatMap((name) => /^skills\/([^/]+)\/SKILL\.md$/.exec(name)?.slice(1) ?? [])
  return [
    ...texts.flatMap(([name, value]) => [injectionReason(value), ...FORBIDDEN.filter(([pattern]) => pattern.test(value)).map(([, why]) => why)]
      .filter(Boolean).map((why) => `${name} was refused because ${why}`)),
    ...text("tools.md").length > TUNING_LIMITS.tools ? [`tools.md is ${text("tools.md").length} characters, over its ${TUNING_LIMITS.tools}: it is in every request of every role, so keep it to what the evidence shows`] : [],
    ...TUNING_ROLES.flatMap((role) => {
      const size = [text(`guidance/${role}.md`), text("tools.md")].filter(Boolean).join("\n\n").length
      return size > TUNING_LIMITS[role] ? [`${role}'s always-on text (guidance/${role}.md with tools.md) is ${size} characters, over its ${TUNING_LIMITS[role]}: move a procedure into a skill, or cut something to pay for it`] : []
    }),
    ...skills.length > TUNING_LIMITS.skills ? [`an overlay ships at most ${TUNING_LIMITS.skills} skills, not ${skills.length}`] : [],
    ...skills.flatMap((name) => skillReasons(name, files[`skills/${name}/SKILL.md`], text("guidance/main.md"))),
    ...texts.filter(([name, value]) => name.endsWith(".md") && SCRIPT.test(value)).map(([name]) => `${name} names a script; overlays ship no scripts yet, so say what to do with the tools the model has`),
    ...files["defaults.json"] === undefined ? [] : defaultsReasons(files["defaults.json"]),
    ...base ? scopeReasons(files, base, roles) : [],
  ]
}

// A skill's checks: its frontmatter names it as its folder does and describes it, it fits its budget,
// and main's guidance names it, which is what makes main load it (an unnamed skill is never opened).
function skillReasons(name, source, mainGuidance) {
  const file = `skills/${name}/SKILL.md`
  const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source)
  const field = (key) => frontField(source, key)
  return [
    !SKILL_NAME.test(name) && `${file}: a skill's folder is tune- and lowercase words joined by hyphens, such as tune-test-first`,
    source.length > TUNING_LIMITS.skill && `${file} is ${source.length} characters, over its ${TUNING_LIMITS.skill}`,
    !front && `${file} needs frontmatter between --- lines with name and description`,
    front && field("name") !== name && `${file}: its frontmatter name must be ${name}, its folder's name`,
    front && !field("description") && `${file} needs a description in its frontmatter: main reads it to decide when to load the skill`,
    (field("description") ?? "").length > TUNING_LIMITS.description && `${file}: its description is over ${TUNING_LIMITS.description} characters`,
    front && !source.slice(front[0].length).trim() && `${file} has no instructions after its frontmatter`,
    !mainGuidance.includes(name) && `${file} is never named in guidance/main.md; add a line there such as "When <the situation>, load the ${name} skill"`,
  ].filter(Boolean)
}

// A frontmatter field of a SKILL.md, unquoted, or undefined.
function frontField(source, key) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source)
  return front?.[1].split(/\r?\n/).map((line) => new RegExp(`^${escapeRegExp(key)}:\\s*(.*)$`).exec(line)?.[1]?.trim().replace(/^(["'])(.*)\1$/, "$2")).find((value) => value !== undefined)
}

function defaultsReasons(source) {
  const parsed = (() => {
    try { return JSON.parse(source) } catch { return undefined }
  })()
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return ["defaults.json must be a JSON object such as {\"coder\": {\"profile\": \"focused\", \"effort\": \"low\"}}"]
  return Object.entries(parsed).flatMap(([role, settings]) => {
    if (!TUNING_ROLES.includes(role)) return [`defaults.json: ${role} is not a role; use main, coder or reviewer`]
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) return [`defaults.json: ${role} must be an object`]
    const keys = role === "coder" ? ["profile", "effort"] : ["effort"]
    return [
      ...Object.keys(settings).filter((key) => !keys.includes(key)).map((key) => `defaults.json: ${role} takes ${keys.join(" and ")}, not ${key}`),
      ...settings.profile !== undefined && !PROFILES.includes(settings.profile) ? [`defaults.json: ${role}.profile is one of ${PROFILES.join(", ")}`] : [],
      ...settings.effort !== undefined && (typeof settings.effort !== "string" || !LEVEL.test(settings.effort)) ? [`defaults.json: ${role}.effort is a named level such as low, high or max`] : [],
    ]
  })
}

function scopeReasons(files, base, roles) {
  if (TUNING_ROLES.every((role) => roles.includes(role))) return []
  const changed = [...new Set([...Object.keys(files), ...Object.keys(base)])].filter((name) => files[name] !== base[name])
  const defaults = (source) => {
    try { return JSON.parse(source ?? "{}") } catch { return {} }
  }
  return [
    ...changed.filter((name) => /^guidance\//.test(name) && !roles.includes(name.slice(9, -3))).map((name) => `${name} changed, but this run tunes ${roles.join(" and ")} only`),
    ...changed.includes("tools.md") ? [`tools.md changed, but it reaches every role and this run tunes ${roles.join(" and ")} only`] : [],
    ...!roles.includes("main") && changed.some((name) => name.startsWith("skills/")) ? ["skills changed, but only main loads skills and this run does not tune main"] : [],
    ...TUNING_ROLES.filter((role) => !roles.includes(role) && JSON.stringify(defaults(files["defaults.json"])[role]) !== JSON.stringify(defaults(base["defaults.json"])[role]))
      .map((role) => `defaults.json changed ${role}'s defaults, but this run tunes ${roles.join(" and ")} only`),
  ]
}

/**
 * What a role's prompt gets from an overlay: its guidance and the tool guidance under one line that
 * says where they come from, or "" when the overlay has none for it.
 */
export function roleTuning(overlay, role) {
  const text = [overlay?.files[`guidance/${role}.md`], overlay?.files["tools.md"]].map((value) => value?.trim()).filter(Boolean).join("\n\n")
  return text ? `Guidance tuned for this model:\n${text}` : ""
}

/** The skills an overlay ships, as { name, description }, by name. */
export function tunedSkills(overlay) {
  return Object.entries(overlay?.files ?? {}).flatMap(([file, source]) => /^skills\/([^/]+)\/SKILL\.md$/.exec(file)?.slice(1)
    .map((name) => ({ name, description: frontField(source, "description") ?? "" })) ?? []).sort((left, right) => left.name.localeCompare(right.name))
}

/** A role's default profile and effort from an overlay: { profile?, effort? }. */
export function tunedDefaults(overlay, role) {
  return overlay?.defaults?.[role] ?? {}
}

/**
 * What a coder's or reviewer's task freezes of an overlay (team-config.js freezeTask and
 * freezeReviewer): its version and the role's text, or undefined when it has none for the role, so a
 * task frozen without one keeps the snapshot digest it always had.
 */
export function frozenTuning(overlay, role) {
  const text = roleTuning(overlay, role)
  return text ? { model: overlay.model, version: overlay.version, text } : undefined
}

/**
 * The overlay in use for a model, read and checked, or undefined when there is none. One that no
 * longer passes checkOverlay (edited by hand) is never applied: it rejects with the reasons.
 */
export async function readOverlay(registryFile, model) {
  if (!registryFile || !model) return undefined
  const folder = modelFolder(registryFile, model)
  const current = await readJSON(path.join(folder, "current.json"))
  if (!Number.isSafeInteger(current?.active) || current.active < 1) return undefined
  return readVersion(folder, model, current.active)
}

async function readVersion(folder, model, version) {
  const directory = path.join(folder, `v${version}`)
  const meta = await readJSON(path.join(directory, "meta.json"))
  if (meta?.model !== model || meta.version !== version) throw new Error(`The tuning overlay ${directory} does not belong to ${model}`)
  const names = (await readdir(directory, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join("/")).filter((name) => name !== "meta.json")
  const files = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await readFile(path.join(directory, name), "utf8")])))
  const reasons = checkOverlay(files)
  if (reasons.length) throw new Error(`The tuning overlay ${directory} was not applied: ${reasons.join("; ")}`)
  return { model, version, status: meta.status, folder: directory, files, defaults: files["defaults.json"] ? JSON.parse(files["defaults.json"]) : {} }
}

/**
 * The overlays in use for the models the registry's main, enabled agents and offered models run,
 * by identity (modelIdentity), read once per session start (the launcher and each reload), and the
 * problems of those that cannot be applied, each a line for the launch's warnings.
 */
export async function loadTuning(registryFile, registry) {
  const references = [registry.main, ...Object.values(registry.specialists).filter((item) => item.enabled && item.model).map((item) => item.model),
    ...Object.entries(registry.providers).flatMap(([id, provider]) => Object.entries(provider.models).filter(([, model]) => model.offered).map(([alias]) => `${id}/${alias}`))]
  const models = [...new Set(references.map((reference) => referenceModel(registry, reference)).filter(Boolean))]
  const read = await Promise.all(models.map((model) => readOverlay(registryFile, model).then((overlay) => ({ model, overlay }), (error) => ({ model, problem: error.message }))))
  return { overlays: Object.fromEntries(read.filter((item) => item.overlay).map((item) => [item.model, item.overlay])),
    problems: read.filter((item) => item.problem).map((item) => `${item.problem}. nurelcode tune undo --model ${item.model} goes back to the overlay before it.`) }
}

/**
 * The overlay a tune session starts from: the files of the one in use, or none. A version that no
 * longer passes its checks starts from nothing, so a tune can replace it.
 */
export async function baseOverlay(registryFile, model) {
  const overlay = await readOverlay(registryFile, model).catch(() => undefined)
  return { version: overlay?.version ?? 0, files: overlay?.files ?? {} }
}

/**
 * Adopts files as a model's next overlay version, at once and with status pending-probe, and makes it
 * the one in use from the next session. Refused, with the reasons, unless checkOverlay passes; a
 * lesson must pass checkLesson. base, the version the files were edited from (0 for none), must still
 * be the one in use: a tune runs for minutes, and another adoption or an undo meanwhile is never
 * silently replaced (error.code TUNING_MOVED). Records it in the model's log and its lesson in
 * EXPERIENCE.md. Resolves { version, parent, folder }.
 * held: written as HELD and not put in use, for the user to adopt (adoptHeld).
 * @param {{ files: Record<string, string>, base?: number, notes?: string[], lesson?: { cue: string, lesson: string, evidence: string, verdict: string }, evidence?: string[], editor?: string, roles?: string[], at?: number, held?: boolean }} change
 */
export async function adoptOverlay(registryFile, model, change) {
  const reasons = [...checkOverlay(change.files), ...change.lesson ? checkLesson(change.lesson) : []]
  if (reasons.length) throw new Error(`The overlay was not adopted: ${reasons.join("; ")}`)
  const folder = modelFolder(registryFile, model)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  return withLock(path.join(folder, "tuning.lock"), async () => {
    const parent = (await readJSON(path.join(folder, "current.json")))?.active ?? 0
    if (change.base !== undefined && change.base !== parent) throw Object.assign(new Error(`the overlay in use changed while this tune ran (${parent ? `v${parent}` : "none"} is in use now; this tune started from ${change.base ? `v${change.base}` : "none"}): run nurelcode tune again to start from it`), { code: "TUNING_MOVED" })
    const version = Math.max(0, ...(await readdir(folder)).flatMap((name) => /^v(\d+)$/.exec(name)?.[1] ?? []).map(Number)) + 1
    const at = change.at ?? Date.now()
    const temporary = path.join(folder, `.v${version}.${randomUUID()}.tmp`)
    const status = change.held ? HELD : PENDING_PROBE
    const meta = { model, version, parent, at, status, roles: change.roles ?? TUNING_ROLES, editor: change.editor ?? null,
      notes: change.notes ?? [], evidence: change.evidence ?? [], ...change.lesson ? { lesson: change.lesson } : {} }
    await Promise.all(Object.entries(change.files).map(async ([name, text]) => {
      await mkdir(path.dirname(path.join(temporary, name)), { recursive: true, mode: 0o700 })
      await writeFile(path.join(temporary, name), text, { mode: 0o600 })
    }))
    await writeFile(path.join(temporary, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 })
    await rename(temporary, path.join(folder, `v${version}`)).catch(async (error) => { await rm(temporary, { recursive: true, force: true }); throw error })
    if (!change.held) await writeJSON(path.join(folder, "current.json"), { version: 1, active: version })
    await appendLog(folder, { at, event: change.held ? "held" : "adopted", model, version, parent, status, editor: meta.editor, roles: meta.roles, notes: meta.notes.length })
    if (change.lesson && !change.held) await appendFile(path.join(folder, "EXPERIENCE.md"), lessonEntry(version, at, change.lesson), { mode: 0o600 })
    return { version, parent, folder: path.join(folder, `v${version}`), ...change.held ? { held: true } : {} }
  }, { operation: "tuning-adopt" })
}

/**
 * The user adopts a model's newest held overlay (adoptOverlay with held): it is put in use, pending its
 * probe, from the next session, with its lesson recorded. Refused when the overlay in use is no longer
 * the one it was made from. Resolves { version, parent }, or undefined when none waits.
 */
export async function adoptHeld(registryFile, model, { at = Date.now() } = {}) {
  const folder = modelFolder(registryFile, model)
  return withLock(path.join(folder, "tuning.lock"), async () => {
    const versions = (await readdir(folder).catch(() => [])).flatMap((name) => /^v(\d+)$/.exec(name)?.[1] ?? []).map(Number).toSorted((a, b) => b - a)
    const metas = await Promise.all(versions.map((version) => readJSON(path.join(folder, `v${version}`, "meta.json"))))
    const meta = metas.find((item) => item?.status === HELD)
    if (!meta) return undefined
    const active = (await readJSON(path.join(folder, "current.json")))?.active ?? 0
    if (meta.parent !== active) throw new Error(`v${meta.version} was made from ${meta.parent ? `v${meta.parent}` : "no overlay"}, and ${active ? `v${active}` : "none"} is in use now: run nurelcode tune again`)
    const status = meta.probe?.status === "passed" ? "passed" : PENDING_PROBE
    await writeJSON(path.join(folder, `v${meta.version}`, "meta.json"), { ...meta, status })
    await writeJSON(path.join(folder, "current.json"), { version: 1, active: meta.version })
    await appendLog(folder, { at, event: "adopted", model, version: meta.version, parent: meta.parent, status, editor: meta.editor, roles: meta.roles, notes: meta.notes.length, by: "user" })
    if (meta.lesson) await appendFile(path.join(folder, "EXPERIENCE.md"), lessonEntry(meta.version, at, meta.lesson), { mode: 0o600 })
    return { version: meta.version, parent: meta.parent, ...meta.probe && { probe: meta.probe } }
  }, { operation: "tuning-adopt" })
}

/** Every model's newest held overlay, waiting for the user, as { model, version, at }. */
export async function heldOverlays(registryFile) {
  const root = tuningFolder(registryFile)
  const folders = (await readdir(root, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory())
  const found = await Promise.all(folders.map(async (entry) => {
    const versions = (await readdir(path.join(root, entry.name))).flatMap((name) => /^v(\d+)$/.exec(name)?.[1] ?? []).map(Number).toSorted((a, b) => b - a)
    const meta = (await Promise.all(versions.map((version) => readJSON(path.join(root, entry.name, `v${version}`, "meta.json"))))).find((item) => item?.status === HELD)
    return meta ? [{ model: meta.model, version: meta.version, at: meta.at, ...meta.probe && { probe: meta.probe.status } }] : []
  }))
  return found.flat()
}

/**
 * Goes back one adoption for a model: the version the one in use was adopted over, or none. From the
 * next session, like an adoption. Resolves { from, to }, or undefined when nothing was in use. The
 * launch sends the user here when an overlay cannot be applied, so a damaged record is no dead end:
 * one naming the version in use that cannot be read leaves none in use (damaged: true), and a version
 * whose own record cannot be read goes back to none.
 */
export async function undoOverlay(registryFile, model, { at = Date.now() } = {}) {
  const folder = modelFolder(registryFile, model)
  const readable = (file) => readJSON(file).then((value) => ({ value }), () => ({ damaged: true }))
  const current = await readable(path.join(folder, "current.json"))
  if (!current.damaged && !current.value?.active) return undefined
  await mkdir(folder, { recursive: true, mode: 0o700 })
  return withLock(path.join(folder, "tuning.lock"), async () => {
    const now = await readable(path.join(folder, "current.json"))
    const from = now.value?.active ?? 0
    if (!now.damaged && !from) return undefined
    const to = from ? (await readable(path.join(folder, `v${from}`, "meta.json"))).value?.parent ?? 0 : 0
    await writeJSON(path.join(folder, "current.json"), { version: 1, active: to })
    await appendLog(folder, { at, event: "undone", model, version: from, to, ...now.damaged ? { damaged: true } : {} })
    return { from, to, ...now.damaged ? { damaged: true } : {} }
  }, { operation: "tuning-undo" })
}

// The comparison runs without a lock. Check both versions again while settling so
// a late result cannot undo a later tune, a manual undo or edits to either overlay.
export async function probePair(registryFile, model, version) {
  const folder = modelFolder(registryFile, model)
  if (!Number.isSafeInteger(version) || version < 1) return
  const meta = await readJSON(path.join(folder, `v${version}`, "meta.json"))
  const active = (await readJSON(path.join(folder, "current.json")))?.active ?? 0
  if (!meta || ![HELD, PENDING_PROBE].includes(meta.status) || meta.probe || !Number.isSafeInteger(meta.parent)
    || meta.parent < 0 || meta.parent >= version || active !== (meta.status === HELD ? meta.parent : version)) return
  return { meta, candidate: await readVersion(folder, model, version),
    base: meta.parent ? await readVersion(folder, model, meta.parent) : undefined }
}

export async function settleProbe(registryFile, pair, probe) {
  const { model, version, parent, status } = pair.meta
  const folder = modelFolder(registryFile, model)
  return withLock(path.join(folder, "tuning.lock"), async () => {
    if (!isDeepStrictEqual(await probePair(registryFile, model, version), pair)) return false
    const at = Date.now()
    const rolledBack = probe.status === "regressed" && status === PENDING_PROBE
    if (rolledBack) await writeJSON(path.join(folder, "current.json"), { version: 1, active: parent })
    const next = status === HELD && probe.status === "passed" ? HELD : probe.status
    await writeJSON(path.join(folder, `v${version}`, "meta.json"), { ...pair.meta, status: next, probe: { ...probe, at } })
    await appendLog(folder, { at, event: "probed", model, version, parent, ...probe, held: status === HELD, rolledBack })
    return true
  }, { operation: "tuning-probe" })
}

/** Records a tune that changed nothing (KEEP_BASE, or a refused edit that kept the overlay). */
export async function recordKeep(registryFile, model, { reason, notes = [], at = Date.now() }) {
  const folder = modelFolder(registryFile, model)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  await appendLog(folder, { at, event: "kept", model, reason, notes: notes.length })
}

/** Every model's tuning history (or one model's), oldest first: adoptions, undos and kept bases. */
export async function tuningHistory(registryFile, model) {
  const root = tuningFolder(registryFile)
  const folders = model ? [tuningKey(model)] : (await readdir(root, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  const entries = await Promise.all(folders.map((name) => readFile(path.join(root, name, "log.jsonl"), "utf8").catch(() => "")))
  return entries.flatMap((text) => text.split("\n").flatMap((line) => {
    try { return line ? [JSON.parse(line)] : [] } catch { return [] }
  })).sort((left, right) => left.at - right.at)
}

/** Every model with an overlay in use, as { model, version, status }. */
export async function overlaysInUse(registryFile) {
  const root = tuningFolder(registryFile)
  const folders = (await readdir(root, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory())
  const found = await Promise.all(folders.map(async (entry) => {
    const active = (await readJSON(path.join(root, entry.name, "current.json")))?.active
    const meta = active ? await readJSON(path.join(root, entry.name, `v${active}`, "meta.json")) : undefined
    return meta ? [{ model: meta.model, version: active, status: meta.status, at: meta.at }] : []
  }))
  return found.flat().sort((left, right) => left.model.localeCompare(right.model))
}

/**
 * Why a lesson entry cannot be kept, as reasons: each field is one line of plain text, and its verdict
 * one of VERDICTS other than confounded, since a lesson resting on confounded evidence is a guess.
 * @param {{ cue?: string, lesson?: string, evidence?: string, verdict?: string }} entry
 */
export function checkLesson(entry) {
  const fields = ["cue", "lesson", "evidence"]
  return [
    ...fields.filter((key) => typeof entry[key] !== "string" || !entry[key].trim() || /[\r\n]/.test(entry[key].trim()) || entry[key].length > 600)
      .map((key) => `the lesson's ${key} must be one line of at most 600 characters`),
    ...fields.flatMap((key) => typeof entry[key] === "string" && injectionReason(entry[key]) ? [`the lesson's ${key} was refused because ${injectionReason(entry[key])}`] : []),
    ...!VERDICTS.includes(entry.verdict) ? [`the lesson's verdict is one of ${VERDICTS.join(", ")}`] : [],
    ...entry.verdict === "confounded" ? ["the lesson rests only on confounded evidence, which cannot tell what the change does: narrow it to what the evidence shows, or write NO_ENTRY"] : [],
  ]
}

function lessonEntry(version, at, lesson) {
  return `## v${version} · ${new Date(at).toISOString().slice(0, 10)} · ${PENDING_PROBE}\ncue: ${lesson.cue}\nlesson: ${lesson.lesson}\nevidence: ${lesson.evidence}\nverdict: ${lesson.verdict}\n\n`
}

async function appendLog(folder, entry) {
  await appendFile(path.join(folder, "log.jsonl"), `${JSON.stringify(entry)}\n`, { mode: 0o600 })
}

async function readJSON(file) {
  const text = await readFile(file, "utf8").catch((error) => { if (error.code === "ENOENT") return undefined; throw error })
  return text === undefined ? undefined : JSON.parse(text)
}

async function writeJSON(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  await rename(temporary, file).catch(async (error) => { await rm(temporary, { force: true }); throw error })
}
