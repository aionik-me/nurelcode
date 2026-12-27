// Derivation challenges (design/differential-council/FINAL.md): one frozen executable challenge for a
// claim a task makes. NurelCode itself dispatches cases to the delivered function and to independently
// formulated references, and compares their answers; nothing a model prints counts. This kernel is
// pure: it resolves the obligation, validates the coder's manifests, enumerates the closed input grammar
// in size order, compares answers and judges the per-side ledger. The driver (src/challenge-run.js)
// runs the sides. Loaded only where a challenge is set: a project or task without one never imports it.

// Resource ceilings: they bound only the check, never the coder's task, which keeps no time limit. A
// project may set them in .nurel/testing.json (up to LIMIT_MAXIMA); a manifest can never raise one.
const CHALLENGE_LIMITS = { challengeMs: 60000, sideMs: 30000, cases: 4096, caseBytes: 64 * 1024, inputBytes: 8 * 1024 * 1024,
  answerBytes: 64 * 1024, outputBytes: 16 * 1024 * 1024, steps: 1000000 }
const LIMIT_MAXIMA = { challengeMs: 600000, sideMs: 300000, cases: 65536, caseBytes: 1024 * 1024, inputBytes: 64 * 1024 * 1024,
  answerBytes: 1024 * 1024, outputBytes: 128 * 1024 * 1024, steps: 50000000 }
// A required small group needs this many distinct cases, or an exhausted smaller declared domain.
const CHALLENGE_FLOOR = 64
const CHALLENGE_FOLDER = "test/challenges"
// The interpreter prefix per extension the built-in adapter runs under; TypeScript needs the project's.
const CHALLENGE_INTERPRETERS = { ".js": "node", ".mjs": "node", ".cjs": "node", ".py": "python3" }
export const MANIFEST_BYTES = 256 * 1024
export const MANIFESTS = 32
// The evidence kinds main may require in this slice; formula arrives with the static-independence report.
const GROUPS = ["small", "boundary"]
const FORMULATIONS = ["enumeration", "closed-form", "specification-predicate"]
const SETTING_KEYS = ["subjects", "require", "boundaries", "reason", "folder", "floor", "limits", "interpreters"]
const MANIFEST_KEYS = ["subject", "compare", "domain", "references", "boundary", "floor", "cases"]
const SCRIPT = /\.(?:[cm]?[jt]s|py)$/
const FIELD = /^[A-Za-z_][\w]{0,40}$/
const REPO_PATH = /^[\w.@+-]+(?:\/[\w.@+-]+)*$/
const SEVERITY = ["disagreed", "formulation-conflict", "invalid", "missing", "incomplete", "agreed"]

/**
 * The obligation a new task freezes (snapshot.team.challenge), from main's workflow_task_start
 * challenge argument, else the project default (.nurel/testing.json challenges, when it names
 * subjects). brief is the task's title and prompt: every anchor quote must occur in it verbatim.
 * Resolves undefined when nothing obligates the task, { off: reason } when main turned the project
 * default off for it (subjects: []), else the frozen policy. Throws what to fix.
 */
export function resolveObligation(input, project, { brief }) {
  const settings = project ?? {}
  if (!input && !settings.subjects?.length) return undefined
  const source = input ?? settings
  const by = input ? "main" : "project"
  const reason = text(source.reason, "challenge reason", 2000)
  if (!Array.isArray(source.subjects) || source.subjects.length > 8) throw new Error("challenge subjects must list at most 8 functions as path#export, such as src/count.js#count")
  if (input && !source.subjects.length) return { off: reason }
  source.subjects.forEach((subject) => requireExport(subject, "challenge subject"))
  if (new Set(source.subjects).size !== source.subjects.length) throw new Error("challenge subjects must not repeat")
  if (!Array.isArray(source.require) || !source.require.length || source.require.some((group) => !GROUPS.includes(group)) || new Set(source.require).size !== source.require.length)
    throw new Error(`challenge require lists the evidence kinds the gate demands: ${GROUPS.join(", ")} (formula is not available yet: ask the coder for a closed-form reference in the brief instead)`)
  const anchors = input?.anchors ?? []
  if (!Array.isArray(anchors) || anchors.length > 32) throw new Error("challenge anchors must list at most 32 { input, output, quote } examples from the user's spec")
  const boundaries = source.boundaries ?? []
  if (!Array.isArray(boundaries) || boundaries.length > 32) throw new Error("challenge boundaries must list at most 32 inputs, each as JSON")
  if (input?.fixed !== undefined && typeof input.fixed !== "boolean") throw new Error("challenge fixed must be true or false")
  return {
    version: 1, by, reason, subjects: [...source.subjects], require: [...source.require],
    anchors: anchors.map((anchor, index) => {
      const quote = text(anchor?.quote, `challenge anchor ${index + 1} quote`, 2000)
      // Occurrence only: the reviewer judges what the quote means.
      if (!brief.includes(quote)) throw new Error(`challenge anchor ${index + 1} quote does not occur verbatim in the brief; copy the exact words of the example from the brief`)
      return { input: exactInput(anchor.input, `challenge anchor ${index + 1} input`), output: exactJSON(anchor.output, `challenge anchor ${index + 1} output`), quote }
    }),
    boundaries: boundaries.map((value, index) => exactInput(value, `challenge boundary ${index + 1}`)),
    fixed: input?.fixed === true, folder: settings.folder ?? CHALLENGE_FOLDER, floor: settings.floor ?? CHALLENGE_FLOOR,
    limits: { ...CHALLENGE_LIMITS, ...settings.limits }, interpreters: { ...CHALLENGE_INTERPRETERS, ...settings.interpreters },
  }
}

/** .nurel/testing.json challenges, checked as a read checks it: interpreters, ceilings, a floor, a folder, and optionally a default obligation. */
export function validateChallengeSettings(value, file) {
  const where = `challenges in ${file}`
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${where} must be a JSON object`)
  const unknown = Object.keys(value).find((key) => !SETTING_KEYS.includes(key))
  if (unknown) throw new Error(`${where} has an unknown key ${unknown}; it takes ${SETTING_KEYS.join(", ")}. Anchors quote a task's brief, so they go in workflow_task_start's challenge, never here.`)
  if (value.subjects !== undefined) {
    if (!Array.isArray(value.subjects) || value.subjects.length > 8) throw new Error(`${where}: subjects must list at most 8 functions as path#export`)
    value.subjects.forEach((subject) => requireExport(subject, `${where}: subject`))
    if (value.subjects.length && (!Array.isArray(value.require) || !value.require.length || value.require.some((group) => !GROUPS.includes(group))))
      throw new Error(`${where}: subjects need require, a list of ${GROUPS.join(", ")}`)
    if (value.subjects.length) text(value.reason, `${where}: reason`, 2000)
  }
  if (value.boundaries !== undefined && (!Array.isArray(value.boundaries) || value.boundaries.length > 32)) throw new Error(`${where}: boundaries must list at most 32 inputs, each a JSON string such as "[92]"`)
  value.boundaries?.forEach((input, index) => exactInput(input, `${where}: boundary ${index + 1}`))
  if (value.folder !== undefined && (typeof value.folder !== "string" || !REPO_PATH.test(value.folder) || value.folder.split("/").some((part) => part === "." || part === "..")))
    throw new Error(`${where}: folder must be the repo-relative folder of the challenge manifests, such as ${CHALLENGE_FOLDER}`)
  if (value.floor !== undefined && (!Number.isSafeInteger(value.floor) || value.floor < 1 || value.floor > CHALLENGE_LIMITS.cases)) throw new Error(`${where}: floor must be a whole number from 1 to ${CHALLENGE_LIMITS.cases}`)
  const limits = value.limits
  if (limits !== undefined && (!limits || typeof limits !== "object" || Array.isArray(limits)
    || Object.entries(limits).some(([key, number]) => !Object.hasOwn(LIMIT_MAXIMA, key) || !Number.isSafeInteger(number) || number < 1 || number > LIMIT_MAXIMA[key])))
    throw new Error(`${where}: limits takes whole numbers for ${Object.entries(LIMIT_MAXIMA).map(([key, most]) => `${key} (at most ${most})`).join(", ")}`)
  const interpreters = value.interpreters
  if (interpreters !== undefined && (!interpreters || typeof interpreters !== "object" || Array.isArray(interpreters)
    || Object.entries(interpreters).some(([extension, command]) => !SCRIPT.test(`x${extension}`) || typeof command !== "string" || !command.trim() || command.length > 200 || /[\0\r\n;&|`$<>]/.test(command))))
    throw new Error(`${where}: interpreters maps an extension (.js, .mjs, .cjs, .ts, .mts, .cts, .py) to the interpreter prefix that runs it, such as {".ts": "node --experimental-strip-types"}; no shell operators`)
  return value
}

/**
 * A coder's manifest (a JSON file in the obligation's folder) checked against the obligation:
 * { manifest } normalised, or { errors }, each saying what to fix. json is parsed with parseExact.
 */
export function validateManifest(json, policy) {
  const errors = []
  const fail = (message) => { errors.push(message); return undefined }
  if (!json || typeof json !== "object" || Array.isArray(json) || isTagged(json)) return { errors: ["the manifest must be a JSON object"] }
  const unknown = Object.keys(json).filter((key) => !MANIFEST_KEYS.includes(key))
  if (unknown.length) fail(`unknown key ${unknown[0]}; a manifest takes ${MANIFEST_KEYS.join(", ")}`)
  const subject = typeof json.subject === "string" && policy.subjects.includes(json.subject) ? json.subject
    : fail(`subject must be one of the obligated functions: ${policy.subjects.join(", ")}`)
  const compare = comparator(json.compare) ?? fail("compare must be \"exact\", \"json\" or { \"abs\": number, \"rel\": number } with a finite tolerance (rel below 1); it is always written, never guessed")
  const fields = json.domain && typeof json.domain === "object" && !Array.isArray(json.domain) && !isTagged(json.domain) ? Object.entries(json.domain) : []
  if (!fields.length || fields.length > 8) fail("domain must name 1 to 8 parameters in call order, such as { \"n\": { \"int\": [0, 12] } }")
  const domain = fields.map(([name, node], index) => FIELD.test(name) ? { name, node: grammar(node, fields.slice(0, index).filter(([, earlier]) => earlier?.int).map(([earlier]) => earlier), `domain.${name}`, fail) }
    : fail(`domain parameter ${name} must be a plain name`))
  const references = json.references === undefined ? [] : Array.isArray(json.references) && json.references.length <= 4 ? json.references.map((reference, index) => {
    const where = `references[${index}]`
    if (!reference || typeof reference !== "object" || Array.isArray(reference)) return fail(`${where} must be { "ref": "path#export", "formulation": ..., "reach"?: ... }`)
    const ref = exportName(reference.ref) ? reference.ref : fail(`${where}.ref must name the reference as path#export, such as test/challenges/count.ref.js#count`)
    if (ref && ref === subject) fail(`${where}.ref is the subject itself`)
    const formulation = FORMULATIONS.includes(reference.formulation) ? reference.formulation : fail(`${where}.formulation must be one of ${FORMULATIONS.join(", ")}`)
    const reach = reference.reach === undefined ? undefined : reachOf(reference.reach, domain, `${where}.reach`, fail)
    return { ref, formulation, ...reach ? { reach } : {} }
  }) : fail("references must list at most 4 references, each { \"ref\": \"path#export\", \"formulation\": \"enumeration\" }") ?? []
  if (new Set(references.map((reference) => reference?.ref)).size !== references.length) fail("references must not repeat")
  const boundary = json.boundary === undefined ? [] : Array.isArray(json.boundary) && json.boundary.length <= 256 ? json.boundary.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || isTagged(entry) || Object.keys(entry).some((key) => !["input", "expected"].includes(key)))
      return fail(`boundary[${index}] must be { "input": [...] or {...}, "expected"?: value }`)
    return { input: entry.input, ...Object.hasOwn(entry, "expected") ? { expected: entry.expected } : {} }
  }) : fail("boundary must list at most 256 cases")
  const floor = json.floor === undefined ? policy.floor : wholeNumber(json.floor, policy.floor, policy.limits.cases) ?? fail(`floor may raise the obligation's floor (${policy.floor}) up to ${policy.limits.cases}, never lower it`)
  const cases = json.cases === undefined ? policy.limits.cases : wholeNumber(json.cases, 1, policy.limits.cases) ?? fail(`cases may be at most the ceiling of ${policy.limits.cases}`)
  if (errors.length) return { errors: errors.slice(0, 12) }
  const named = { boundary: boundary.map((entry) => entry.input), anchors: policy.anchors.map((anchor) => anchor.input), requested: policy.boundaries }
  const misnamed = Object.entries(named).flatMap(([group, inputs]) => inputs.map((input) => argsOf(input, domain)).filter((args) => typeof args === "string").map((why) => `${group}: ${why}`))
  if (misnamed.length) return { errors: misnamed.slice(0, 12) }
  return { manifest: { subject, compare, domain, references, boundary, floor, cases } }
}

/**
 * The cases a manifest's challenge dispatches, each once with a parent-owned id: the small domain
 * enumerated in size order, the manifest's boundary cases, the obligation's boundaries (the
 * requested inputs) and anchors. Each distinct input is one case, and every case counts against the
 * frozen case and input ceilings, whichever group it is in. The named inputs are reserved first (main's
 * anchors, then its requested inputs, then the manifest's boundary cases), so the small domain fills
 * only the room they leave. Past a ceiling a case is dropped, never dispatched, and says why. sides
 * lists the ids each reference receives (its reach).
 */
export function planCases(manifest, policy) {
  const limits = { ...policy.limits, cases: manifest.cases }
  const cases = []
  const index = new Map()
  const used = { bytes: 0 }
  const dropped = []
  const named = [...policy.anchors.map((anchor) => anchor.input), ...policy.boundaries, ...manifest.boundary.map((entry) => entry.input)]
    .map((input) => JSON.stringify(argsOf(input, manifest.domain)))
  const reserved = reserve(named, limits)
  // A case kept answers { id }; one refused answers { why } and whether the case count ran out.
  const keep = (args) => {
    const key = JSON.stringify(args)
    if (index.has(key)) return { id: index.get(key) }
    const bytes = Buffer.byteLength(key)
    if (bytes > limits.caseBytes) return { why: `input of ${bytes} bytes is over the ${limits.caseBytes}-byte case ceiling` }
    // What the reserved named inputs still need, less this one when it is one of them.
    const own = reserved.keys.has(key)
    if (cases.length + 1 + reserved.keys.size - Number(own) > limits.cases) return { why: `the ${limits.cases}-case ceiling was reached`, full: true }
    if (used.bytes + bytes + reserved.bytes - (own ? bytes : 0) > limits.inputBytes) return { why: `the ${limits.inputBytes}-byte input ceiling was reached` }
    if (own) {
      reserved.keys.delete(key)
      reserved.bytes -= bytes
    }
    used.bytes += bytes
    const id = cases.length + 1
    cases.push({ id, args })
    index.set(key, id)
    return { id }
  }
  const dispatch = (args, group, input) => {
    const kept = keep(args)
    if (kept.id === undefined) dropped.push({ group, input: show(input), why: kept.why })
    return kept.id
  }
  const small = enumerateSmall(manifest.domain, limits, keep)
  const literal = (args) => manifest.boundary.find((entry) => JSON.stringify(argsOf(entry.input, manifest.domain)) === JSON.stringify(args))
  const boundary = manifest.boundary.map((entry) => ({ id: dispatch(argsOf(entry.input, manifest.domain), "boundary", entry.input), input: entry.input, ...Object.hasOwn(entry, "expected") ? { expected: entry.expected } : {} }))
  const requested = policy.boundaries.map((input) => {
    const args = argsOf(input, manifest.domain)
    const known = literal(args)
    return { id: dispatch(args, "requested", input), input, ...known && Object.hasOwn(known, "expected") ? { expected: known.expected } : {} }
  })
  const anchors = policy.anchors.map((anchor) => ({ id: dispatch(argsOf(anchor.input, manifest.domain), "anchor", anchor.input), input: anchor.input, output: anchor.output, quote: anchor.quote }))
  const reaches = (reference, id) => !reference.reach || Object.entries(reference.reach).every(([name, [lo, hi]]) => {
    const at = manifest.domain.findIndex((field) => field.name === name)
    const measure = magnitude(cases[id - 1].args[at])
    return measure >= lo && measure <= hi
  })
  return { cases, small, boundary, requested, anchors, dropped, sides: manifest.references.map((reference) => cases.filter((item) => reaches(reference, item.id)).map((item) => item.id)) }
}

// The room the ceilings hold for named inputs (canonical keys, in priority order): each distinct one
// within the case ceiling, as many as fit the case count and the input bytes. Those left out are
// refused when their turn comes and stay named gaps.
function reserve(keys, limits) {
  const reserved = { keys: new Set(), bytes: 0 }
  for (const key of keys) {
    const bytes = Buffer.byteLength(key)
    if (reserved.keys.has(key) || bytes > limits.caseBytes || reserved.keys.size >= limits.cases || reserved.bytes + bytes > limits.inputBytes) continue
    reserved.keys.add(key)
    reserved.bytes += bytes
  }
  return reserved
}

/**
 * The ledger of one subject's challenge: rows per group and oracle, compared from the answers each
 * side gave (answers[0] the subject's, then each reference's: Map id -> { value } | { error } |
 * { oversized }), with each side's run detail (sides[i].detail when it did not finish cleanly) and
 * whether each reference statically reaches the subject (reach[i]: the import chain, or null when
 * no static dependency was found), and the references' blobs for their oracle names. Two crashes
 * never agree; a subject error against an answering oracle is a witness; a reference error, a
 * missing answer, a side that did not finish cleanly or a case beyond every oracle is a gap.
 */
export function judge({ policy, manifest, plan, answers, sides, reach, blobs = [] }) {
  const subject = manifest.subject
  const mine = answers[0]
  const required = (group) => group === "anchor" || policy.require.includes(group === "requested" ? "boundary" : group)
  const valued = (answer) => Boolean(answer) && Object.hasOwn(answer, "value")
  // The subject's answer counts as compared when it answered at all: its error against an answering oracle is a witness.
  const comparable = (id) => mine.has(id) && !mine.get(id).oversized
  const references = manifest.references.map((reference, index) => ({ ...reference, index, answers: answers[index + 1], oracle: `ref:${reference.ref}${blobs[index] ? `@${blobs[index]}` : ""}`,
    reach: reach[index] ? `${reference.ref} statically reaches the subject (${reach[index]}), so it is no independent reference` : undefined }))
  const covers = (reference) => (item) => item.id !== undefined && plan.sides[reference.index].includes(item.id)
  const dispatched = (items) => items.filter((item) => item.id !== undefined)
  // One oracle's row over the cases it judges: expected(item) is { value } once both answers are in, else undefined.
  // A side that did not finish cleanly (stopped at a ceiling, crashed, forged or repeated answers) leaves
  // every row it answers in incomplete, even when each answer it gave agrees: exhaustion is never agreement.
  const unclean = (index) => sides[index]?.detail ? `${index ? "the reference" : "the subject"} did not finish cleanly: ${sides[index].detail}` : undefined
  const row = ({ group, oracle, formulation, items, answer, expected, why = "", extra = [], side, by }) => {
    const judged = dispatched(items)
    const compared = judged.filter((item) => expected(item) !== undefined)
    const disagreeing = compared.filter((item) => !same(answer(item), expected(item).value, manifest.compare))
    const missing = judged.length - compared.length
    const gaps = [...extra, missing && `${missing} of ${judged.length} cases have no comparable answer${why}`, ...by.map(unclean)].filter(Boolean)
    const first = disagreeing[0]
    return { subject, group, oracle, ...formulation ? { formulation } : {}, ...side ? { side } : {}, required: required(group),
      planned: judged.length, compared: compared.length, agreed: compared.length - disagreeing.length,
      ...first ? { counterexample: { input: show(plan.cases[first.id - 1].args), subject: answerText(answer(first)), oracle: show(expected(first).value) } } : {},
      ...gaps.length ? { gap: clip(gaps.join("; "), 600) } : {} }
  }
  const versus = (reference, group, items, extra = []) => row({ group, oracle: reference.oracle, formulation: reference.formulation, items, extra: [reference.reach, ...extra].filter(Boolean),
    answer: (item) => mine.get(item.id), expected: (item) => comparable(item.id) && valued(reference.answers.get(item.id)) ? { value: reference.answers.get(item.id).value } : undefined,
    why: [oversized(mine, "subject"), referenceErrors(reference.answers)].join(""), by: [0, reference.index + 1] })
  const literal = (group, items, key) => row({ group, oracle: "literal", formulation: "known answer", items, answer: (item) => mine.get(item.id),
    expected: (item) => comparable(item.id) ? { value: item[key] } : undefined, why: oversized(mine, "subject"), by: [0] })
  const unjudged = (items, group) => {
    const left = dispatched(items).filter((item) => item.expected === undefined && !references.some((reference) => covers(reference)(item)))
    return left.length ? [{ subject, group, oracle: "none", required: required(group), planned: left.length, compared: 0, agreed: 0,
      gap: clip(`no oracle judges ${left.length} case${left.length === 1 ? "" : "s"} (${left.slice(0, 3).map((item) => show(item.input)).join(", ")}): add a reference whose reach covers them, or an expected value`, 600) }] : []
  }
  const scaled = (group, items) => [...references.filter((reference) => items.some(covers(reference))).map((reference) => versus(reference, group, items.filter(covers(reference)))),
    ...items.some((item) => item.id !== undefined && item.expected !== undefined) ? [literal(group, items.filter((item) => item.expected !== undefined), "expected")] : [], ...unjudged(items, group)]
  const smallItems = plan.small.ids.map((id) => ({ id }))
  const floorGap = plan.small.exhausted || smallItems.length >= manifest.floor ? undefined
    : `${smallItems.length} distinct cases, below the floor of ${manifest.floor}, and the declared domain was not exhausted`
  const smallRows = references.map((reference) => {
    const beyond = smallItems.filter((item) => !covers(reference)(item)).length
    const built = versus(reference, "small", smallItems.filter(covers(reference)), [beyond && `${beyond} small cases are beyond its reach`, plan.small.stop, floorGap, !smallItems.length && "no small cases"])
    return { ...built, planned: smallItems.length, prefix: plan.small.text }
  })
  const requested = dispatched(plan.requested).slice(0, 3).map((item) => `${show(item.input)} -> ${answerText(mine.get(item.id))}`).join("; ")
  // Anchors run against each side separately: the subject's row, then each reference's.
  const anchorRows = plan.anchors.length ? [literal("anchor", plan.anchors, "output"), ...references.filter((reference) => plan.anchors.some(covers(reference))).map((reference) =>
    row({ group: "anchor", oracle: "literal", formulation: reference.formulation, side: reference.oracle, items: plan.anchors.filter(covers(reference)),
      answer: (item) => reference.answers.get(item.id), expected: (item) => valued(reference.answers.get(item.id)) ? { value: item.output } : undefined,
      why: referenceErrors(reference.answers), by: [reference.index + 1] }))] : []
  const dropped = Object.entries(Object.groupBy(plan.dropped.filter((item) => item.group !== "small"), (item) => item.group)).map(([group, items]) => ({ subject, group, oracle: "none",
    required: required(group), planned: items.length, compared: 0, agreed: 0, gap: clip(`${items.length} case${items.length === 1 ? " was" : "s were"} not dispatched: ${items[0].why} (${items[0].input})`, 600) }))
  const absent = [policy.require.includes("small") && !references.length && { subject, group: "small", oracle: "none", required: true, planned: smallItems.length, compared: 0, agreed: 0, gap: "no reference to compare the small domain against" },
    policy.require.includes("boundary") && !plan.boundary.length && !plan.requested.length && { subject, group: "boundary", oracle: "none", required: true, planned: 0, compared: 0, agreed: 0,
      gap: "no boundary cases: list thresholds and their neighbours, maxima and the requested input" }].filter(Boolean)
  const rows = [...smallRows, ...scaled("boundary", plan.boundary), ...scaled("requested", plan.requested).map((built) => requested ? { ...built, answer: clip(requested, 300) } : built),
    ...anchorRows, ...dropped, ...absent]
  // The two-sided ledger, per anchor: a subject that misses it while every answering reference gives
  // the same answer is a formulation conflict; any other miss, on either side, is a disagreement.
  const anchorOutcome = (item) => {
    const own = mine.get(item.id)
    const answering = references.filter((reference) => covers(reference)(item) && valued(reference.answers.get(item.id)))
    const wrong = answering.filter((reference) => !same(reference.answers.get(item.id), item.output, manifest.compare))
    if (!comparable(item.id)) return wrong.length ? "disagreed" : "fine"
    if (same(own, item.output, manifest.compare)) return wrong.length ? "disagreed" : "fine"
    return valued(own) && answering.length && answering.every((reference) => same(reference.answers.get(item.id), own.value, manifest.compare)) ? "conflict" : "disagreed"
  }
  const outcomes = dispatched(plan.anchors).map((item) => ({ item, outcome: anchorOutcome(item) }))
  const disagreed = rows.some((entry) => entry.group !== "anchor" && entry.compared > entry.agreed) || outcomes.some((entry) => entry.outcome === "disagreed")
  const conflict = outcomes.find((entry) => entry.outcome === "conflict")?.item
  const verdict = disagreed ? "disagreed" : conflict ? "formulation-conflict" : rows.some((entry) => entry.required && entry.gap) ? "incomplete" : "agreed"
  return { verdict, rows, ...verdict === "formulation-conflict" ? { witness: clip(`subject and reference both answer ${answerText(mine.get(conflict.id))} for ${show(conflict.input)}, but the brief says ${show(conflict.output)} ("${conflict.quote}")`, 600) } : {} }
}

/** The whole challenge's verdict from its subjects': the most severe. */
export function overallVerdict(verdicts) {
  return SEVERITY.find((verdict) => verdicts.includes(verdict)) ?? "agreed"
}

/**
 * main's waiver applied to a judged record: every required row left short is waived, and the verdict
 * stays incomplete, never agreed. A waiver never touches a disagreement, a conflict, an invalid or a
 * missing manifest. waiver: { tree, reason, by } for this candidate, or undefined.
 */
export function applyWaiver(record, waiver) {
  if (!waiver || record.verdict !== "incomplete") return record
  const waived = record.rows.flatMap((row, index) => row.required && row.gap ? [{ row: index, reason: waiver.reason, candidate: waiver.tree, by: waiver.by }] : [])
  return waived.length ? { ...record, waived } : record
}

// Size-order enumeration of a domain: level L holds the inputs whose largest step from a field's
// start is L (an int's distance from its value nearest zero, a length past its minimum, an index into
// a choice). Levels go 0, 1, 2, ... until one covers the whole declared domain (exhausted), the case
// count is reached (the completed levels are the stated prefix), or a ceiling stops it (truncated).
// Only distinct inputs count: a repeated input (a choice listed twice) is dispatched once and counted
// once, and the levels go on past it. keep(args) dispatches a case and answers { id }, or { why, full }
// when a ceiling refused it (full: the case count ran out, which ends the stated prefix).
function enumerateSmall(domain, limits, keep) {
  const ids = new Set()
  const budget = { steps: limits.steps, stop: undefined, capped: false }
  const result = (level, exhausted) => ({ ids: [...ids], exhausted, prefix: level, text: coverageText(domain, level, exhausted, ids.size), ...budget.stop ? { stop: budget.stop } : {} })
  for (let level = 0; ; level++) {
    budget.capped = false
    for (const args of tuples(domain, 0, level, [], -1, budget, limits)) {
      const kept = keep(args)
      if (kept.full) return result(level - 1, false)
      if (kept.id === undefined) {
        budget.stop = `truncated: a case of level ${level} is over the input ceilings`
        return result(level - 1, false)
      }
      ids.add(kept.id)
    }
    if (budget.stop) return result(level - 1, false)
    if (!budget.capped) return result(level, true)
  }
}

// The tuples whose largest field level is exactly `level`, fields in order; bounds may name earlier fields.
function* tuples(domain, index, level, prefix, highest, budget, limits) {
  if (index === domain.length) {
    if (highest === level) yield prefix
    return
  }
  const named = Object.fromEntries(domain.slice(0, index).map((field, at) => [field.name, prefix[at]]))
  const exactly = index === domain.length - 1 && highest < level
  for (const [value, at] of values(domain[index].node, level, named, budget, limits, exactly)) {
    if (budget.stop) return
    yield* tuples(domain, index + 1, level, [...prefix, value], Math.max(highest, at), budget, limits)
  }
}

// A field's values of level at most `level`, each with its level, smallest first. Every value costs a
// step of the frozen generation bound, a sequence one per item it holds; an array or string whose
// shortest form at this length would already pass the case ceiling is never built.
function* values(node, level, named, budget, limits, exactly = false) {
  const step = (cost = 1) => {
    budget.steps -= cost
    if (budget.steps < 0) budget.stop = `truncated: the enumeration reached its bound of ${limits.steps} generation steps`
    return !budget.stop
  }
  if (node.int) {
    const [lo, hi] = node.int.map((bound) => typeof bound === "string" ? Number(named[bound]?.$int) : bound)
    if (lo > hi) return
    const start = Math.min(Math.max(0, lo), hi)
    if (start - level > lo || start + level < hi) budget.capped = true
    for (let distance = exactly ? level : 0; distance <= level; distance++) for (const value of distance ? [start + distance, start - distance] : [start]) {
      if (value < lo || value > hi) continue
      if (!step()) return
      yield [{ $int: String(value) }, distance]
    }
    return
  }
  if (node.bool) {
    if (level < 1) budget.capped = true
    for (const [value, at] of [[false, 0], [true, 1]].filter(([, at]) => at <= level && (!exactly || at === level))) {
      if (!step()) return
      yield [value, at]
    }
    return
  }
  if (node.choice) {
    if (node.choice.length - 1 > level) budget.capped = true
    for (const [at, value] of node.choice.slice(0, level + 1).entries()) {
      if (exactly && at !== level) continue
      if (!step()) return
      yield [value, at]
    }
    return
  }
  const sequence = node.array ?? node.string
  const element = node.array ? node.array.of : { choice: [...node.string.alphabet] }
  const [lo, hi] = sequence.length
  if (lo + level < hi) budget.capped = true
  for (let length = lo; length <= Math.min(hi, lo + level); length++) {
    if (length * (minimumBytes(element) + 1) + 2 > limits.caseBytes) {
      budget.stop = `truncated: inputs of length ${length} are over the ${limits.caseBytes}-byte case ceiling`
      return
    }
    for (const [items, at] of product(element, length, level, budget, limits)) {
      if (!step(Math.max(1, length))) return
      yield [node.string ? items.join("") : items, Math.max(length - lo, at)]
    }
  }
}

// Every sequence of `length` element values of level at most `level`, with its largest level, as an
// odometer over one value iterator per position: iterative, so a long sequence never deepens the stack.
function* product(element, length, level, budget, limits) {
  if (!length) {
    yield [[], 0]
    return
  }
  const iterators = [values(element, level, {}, budget, limits)]
  const chosen = []
  while (iterators.length) {
    const next = iterators.at(-1).next()
    if (budget.stop) return
    if (next.done) {
      iterators.pop()
      continue
    }
    chosen[iterators.length - 1] = next.value
    if (iterators.length < length) {
      iterators.push(values(element, level, {}, budget, limits))
      continue
    }
    yield [chosen.map(([value]) => value), chosen.reduce((most, [, at]) => Math.max(most, at), 0)]
  }
}

// The fewest bytes one value of a node serialises to.
function minimumBytes(node) {
  if (node.int) return 12
  if (node.bool) return 4
  if (node.choice) return Math.min(...node.choice.map((value) => JSON.stringify(value).length))
  if (node.string) return node.string.length[0] + 2
  return 2 + node.array.length[0] * (minimumBytes(node.array.of) + 1)
}

// "all inputs with n in 0..7" for a completed level, or the whole declared domain.
function coverageText(domain, level, exhausted, count) {
  if (exhausted) return `the whole declared domain (${count} input${count === 1 ? "" : "s"})`
  if (level < 0) return `no size level was completed (${count} inputs compared)`
  const field = (entry) => {
    const node = entry.node
    if (node.int) {
      const [lo, hi] = node.int
      if (typeof lo === "string" || typeof hi === "string") return `${entry.name} within ${level} of its start`
      const start = Math.min(Math.max(0, lo), hi)
      return `${entry.name} in ${Math.max(lo, start - level)}..${Math.min(hi, start + level)}`
    }
    if (node.array || node.string) return `${entry.name} of length up to ${(node.array ?? node.string).length[0] + level}`
    return node.bool ? entry.name : `${entry.name} among its first ${level + 1} choices`
  }
  return `all inputs with ${domain.map(field).join(", ")} (${count} inputs)`
}

// A grammar node checked and made plain (ints as numbers): int [lo, hi] (a bound may name an earlier
// int parameter), bool, choice [values], array { of, length: [lo, hi] }, string { alphabet, length }.
function grammar(node, earlier, where, fail, nested = false) {
  if (!node || typeof node !== "object" || Array.isArray(node) || isTagged(node) || Object.keys(node).length !== 1)
    return fail(`${where} must be one of { "int": [lo, hi] }, { "bool": true }, { "choice": [...] }, { "array": { "of": ..., "length": [lo, hi] } }, { "string": { "alphabet": "ab", "length": [lo, hi] } }`)
  const [kind, value] = Object.entries(node)[0]
  const bound = (item) => nested ? small(item) : typeof item === "string" && earlier.includes(item) ? item : small(item)
  if (kind === "int") {
    const bounds = Array.isArray(value) && value.length === 2 ? value.map(bound) : []
    return bounds.length === 2 && bounds.every((item) => item !== undefined) && (bounds.some((item) => typeof item === "string") || bounds[0] <= bounds[1])
      ? { int: bounds } : fail(`${where}.int must be [lo, hi], whole numbers with lo <= hi${nested ? "" : ", or an earlier parameter's name"}`)
  }
  if (kind === "bool") return value === true ? { bool: true } : fail(`${where}.bool must be true`)
  if (kind === "choice") return Array.isArray(value) && value.length >= 1 && value.length <= 64 ? { choice: value } : fail(`${where}.choice must list 1 to 64 values`)
  const length = (item) => Array.isArray(item) && item.length === 2 && item.every((number) => small(number) !== undefined && small(number) >= 0) && small(item[0]) <= small(item[1]) ? item.map(small) : undefined
  if (kind === "array") {
    const of = value && typeof value === "object" && !Array.isArray(value) ? grammar(value.of, [], `${where}.array.of`, fail, true) : undefined
    const range = length(value?.length)
    return of && range ? { array: { of, length: range } } : fail(`${where}.array must be { "of": grammar, "length": [lo, hi] }`)
  }
  if (kind === "string") {
    const range = length(value?.length)
    return typeof value?.alphabet === "string" && value.alphabet.length >= 1 && value.alphabet.length <= 64 && new Set(value.alphabet).size === value.alphabet.length && range
      ? { string: { alphabet: value.alphabet, length: range } } : fail(`${where}.string must be { "alphabet": "distinct characters", "length": [lo, hi] }`)
  }
  return fail(`${where} has an unknown kind ${kind}`)
}

function reachOf(value, domain, where, fail) {
  if (!value || typeof value !== "object" || Array.isArray(value) || isTagged(value)) return fail(`${where} must map parameters to [lo, hi], such as { "n": [0, 12] }`)
  const entries = Object.entries(value).map(([name, range]) => {
    const field = domain.find((item) => item?.name === name)
    const bounds = Array.isArray(range) && range.length === 2 ? range.map(small) : []
    return field && bounds.length === 2 && bounds.every((item) => item !== undefined) && bounds[0] <= bounds[1] ? [name, bounds] : fail(`${where}.${name} must be [lo, hi] for a domain parameter (an int's value, an array's or string's length)`)
  })
  return Object.fromEntries(entries.filter(Boolean))
}

// A case input as an argument list in the domain's order: a list is taken as written; an object
// names every parameter. A string says what does not match.
function argsOf(input, domain) {
  if (Array.isArray(input)) return input.length === domain.length ? input : `${show(input)} gives ${input.length} arguments; the domain has ${domain.length} (${domain.map((field) => field.name).join(", ")})`
  if (!input || typeof input !== "object" || isTagged(input)) return `${show(input)} must be an argument list or an object of the domain's parameters`
  const names = domain.map((field) => field.name)
  const keys = Object.keys(input)
  if (keys.length !== names.length || keys.some((key) => !names.includes(key))) return `${show(input)} names ${keys.join(", ") || "nothing"}; the domain's parameters are ${names.join(", ")}`
  return names.map((name) => input[name])
}

// An int's value or a sequence's length, the measure a reach bounds.
function magnitude(value) {
  if (isInt(value)) return Number(value.$int)
  if (typeof value === "string" || Array.isArray(value)) return value.length
  return 0
}

/**
 * Whether an answer ({ value } or { error }; an error never agrees) matches an expected canonical
 * value under the manifest's comparator: exact compares canonical values with object key order
 * significant; json ignores key order; { abs, rel } also allows numbers within the tolerance.
 */
function same(answer, expected, compare) {
  if (!answer || !Object.hasOwn(answer, "value")) return false
  if (compare === "exact") return JSON.stringify(answer.value) === JSON.stringify(expected)
  return equal(answer.value, expected, compare === "json" ? undefined : compare)
}

function equal(left, right, tolerance) {
  const [a, b] = [rational(left), rational(right)]
  if (tolerance && a && b) {
    // In exact rationals: |a - b| <= abs, or |a - b| <= rel * max(|a|, |b|). A double is the exact dyadic value it holds.
    const difference = magnitudeOf([a[0] * b[1] - b[0] * a[1], a[1] * b[1]])
    const larger = [magnitudeOf(a), magnitudeOf(b)].reduce((most, item) => atMost(most, item) ? item : most)
    const [abs, rel] = [rational(tolerance.abs ?? 0), rational(tolerance.rel ?? 0)]
    return atMost(difference, abs) || atMost(difference, [rel[0] * larger[0], rel[1] * larger[1]])
  }
  if (Array.isArray(left) || Array.isArray(right)) return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, index) => equal(item, right[index], tolerance))
  if (left && right && typeof left === "object" && typeof right === "object") {
    const keys = Object.keys(left)
    return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && equal(left[key], right[key], tolerance))
  }
  return left === right
}

// A number as an exact fraction [numerator, denominator > 0] of BigInts: an { $int } as written, a
// finite double as the dyadic value it holds (doubling a non-integral double is exact). Else undefined.
function rational(value) {
  if (isInt(value)) return [BigInt(value.$int), 1n]
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  let numerator = value
  let denominator = 1n
  for (; !Number.isInteger(numerator); denominator *= 2n) numerator *= 2
  return [BigInt(numerator), denominator]
}

const magnitudeOf = ([numerator, denominator]) => [numerator < 0n ? -numerator : numerator, denominator]
const atMost = (left, right) => left[0] * right[1] <= right[0] * left[1]

function comparator(value) {
  if (value === "exact" || value === "json") return value
  if (!value || typeof value !== "object" || Array.isArray(value) || isTagged(value) || Object.keys(value).some((key) => !["abs", "rel"].includes(key))) return undefined
  const abs = value.abs === undefined ? 0 : plainNumber(value.abs)
  const rel = value.rel === undefined ? 0 : plainNumber(value.rel)
  return Number.isFinite(abs) && Number.isFinite(rel) && abs >= 0 && rel >= 0 && rel < 1 && abs + rel > 0 ? { abs, rel } : undefined
}

/**
 * JSON text parsed exactly into canonical values: an integer of any size (and any integral number)
 * becomes { $int: "digits" }, so a count past 2^53 is never rounded. Throws on anything but JSON.
 */
export function parseExact(source) {
  const state = { at: 0 }
  const value = readValue(source, state, 0)
  space(source, state)
  if (state.at !== source.length) throw new Error(`unexpected text at ${state.at}`)
  return value
}

// The most digits an exponent may expand a number to: a longer integer must be written out.
const INTEGER_DIGITS = 4096
const STRING = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y

function readValue(source, state, depth) {
  if (depth > 64) throw new Error("JSON nested too deeply")
  space(source, state)
  const char = source[state.at]
  if (char === "{" || char === "[") {
    state.at += 1
    const items = []
    for (;;) {
      space(source, state)
      if (source[state.at] === (char === "{" ? "}" : "]") && !items.length) break
      const key = char === "{" ? matched(source, state, STRING, "a string key") : undefined
      if (char === "{") {
        space(source, state)
        if (source[state.at] !== ":") throw new Error(`expected : at ${state.at}`)
        state.at += 1
      }
      items.push([key === undefined ? undefined : JSON.parse(key), readValue(source, state, depth + 1)])
      space(source, state)
      if (source[state.at] === ",") { state.at += 1; continue }
      if (source[state.at] === (char === "{" ? "}" : "]")) break
      throw new Error(`expected , or ${char === "{" ? "}" : "]"} at ${state.at}`)
    }
    state.at += 1
    // fromEntries defines own properties, so a "__proto__" key is data, never a prototype.
    return char === "{" ? Object.fromEntries(items) : items.map(([, value]) => value)
  }
  if (char === "\"") return JSON.parse(matched(source, state, STRING, "a string"))
  for (const [word, value] of [["true", true], ["false", false], ["null", null]]) if (source.startsWith(word, state.at)) {
    state.at += word.length
    return value
  }
  return exactNumber(matched(source, state, NUMBER, "a value"))
}

function matched(source, state, pattern, what) {
  pattern.lastIndex = state.at
  const found = pattern.exec(source)
  if (!found) throw new Error(`expected ${what} at ${state.at}`)
  state.at = pattern.lastIndex
  return found[0]
}

function space(source, state) {
  while (/\s/.test(source[state.at] ?? "")) state.at += 1
}

// A JSON number literal read from its decimal digits, never through a double: an integral value, in
// any form (9007199254740993.0, 1.0000000000000001e16, 1e400), becomes its exact { $int }; a fraction
// stays a number. An exponent that would write out more digits than INTEGER_DIGITS (or the literal) is refused.
function exactNumber(literal) {
  const [, sign, whole, fraction = "", exponent = "0"] = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(literal)
  const digits = `${whole}${fraction}`.replace(/^0+/, "")
  if (!digits) return { $int: "0" }
  const kept = digits.replace(/0+$/, "")
  // The value is kept * 10^shift.
  const shift = Number(exponent) - fraction.length + digits.length - kept.length
  if (shift < 0) return Number(literal)
  if (kept.length + shift > Math.max(INTEGER_DIGITS, literal.length)) throw new Error(`the number ${literal.slice(0, 40)} is too large to hold exactly; write it out in at most ${INTEGER_DIGITS} digits`)
  return { $int: `${sign}${kept}${"0".repeat(shift)}` }
}

/** A canonical value as one readable line: integers as plain digits, strings quoted. */
export function show(value) {
  return clip(display(value), 300)
}

function display(value) {
  if (isInt(value)) return value.$int
  if (Array.isArray(value)) return `[${value.map(display).join(", ")}]`
  if (value && typeof value === "object") {
    if (typeof value.$float === "string") return value.$float
    if (value.$undefined === true) return "undefined"
    if (Array.isArray(value.$map)) return `Map(${value.$map.map(([key, item]) => `${display(key)} => ${display(item)}`).join(", ")})`
    if (Array.isArray(value.$set)) return `Set(${value.$set.map(display).join(", ")})`
    return `{${Object.entries(value).map(([key, item]) => `${key}: ${display(item)}`).join(", ")}}`
  }
  return JSON.stringify(value) ?? String(value)
}

function answerText(answer) {
  if (!answer) return "no answer"
  if (answer.oversized) return `an answer of ${answer.oversized} bytes, over the ceiling`
  return Object.hasOwn(answer, "value") ? show(answer.value) : `error: ${clip(answer.error ?? "unknown", 200)}`
}

function referenceErrors(answers) {
  const failed = [...answers.values()].find((answer) => answer.error !== undefined || answer.oversized)
  return failed ? `; the reference gave ${answerText(failed)}` : ""
}

function oversized(answers, side) {
  const found = [...answers.values()].find((answer) => answer.oversized)
  return found ? `; the ${side} gave ${answerText(found)}` : ""
}

const isInt = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value) && typeof value.$int === "string" && Object.keys(value).length === 1
const isTagged = (value) => Object.keys(value).some((key) => key.startsWith("$"))
const small = (value) => isInt(value) && Number.isSafeInteger(Number(value.$int)) && Math.abs(Number(value.$int)) <= 1000000000 ? Number(value.$int) : typeof value === "number" && Number.isSafeInteger(value) ? value : undefined
const plainNumber = (value) => isInt(value) ? Number(value.$int) : typeof value === "number" ? value : NaN
const wholeNumber = (value, lo, hi) => {
  const number = small(value)
  return number !== undefined && number >= lo && number <= hi ? number : undefined
}
const clip = (value, limit) => String(value).replace(/\s+/g, " ").trim().slice(0, limit)

function text(value, what, limit) {
  if (typeof value !== "string" || !value.trim() || value.length > limit) throw new Error(`${what} must be text of at most ${limit} characters`)
  return value.trim()
}

// A path#export inside the repository: a script file and a plain export name (default too).
function exportName(value) {
  if (typeof value !== "string" || value.length > 500) return false
  const [file, name, ...rest] = value.split("#")
  return !rest.length && REPO_PATH.test(file ?? "") && SCRIPT.test(file) && !file.split("/").some((part) => part === "." || part === "..") && /^[A-Za-z_$][\w$]*$/.test(name ?? "")
}

function requireExport(value, what) {
  if (!exportName(value)) throw new Error(`${what} ${JSON.stringify(value)} must be a repo path and export, such as src/count.js#count (.js, .mjs, .cjs, .ts, .mts, .cts or .py)`)
}

// main's input or output text as exact JSON; an input is an argument list or an object of parameters.
function exactJSON(value, what) {
  if (typeof value !== "string" || !value.trim() || value.length > 65536) throw new Error(`${what} must be JSON text, such as 3 or [1, 2]`)
  try { return parseExact(value) } catch (error) { throw new Error(`${what} is not JSON (${error.message}); write it as JSON, such as [3] or {"n": 3}`) }
}

function exactInput(value, what) {
  const input = exactJSON(value, what)
  if (!input || typeof input !== "object" || isTagged(input)) throw new Error(`${what} must be a JSON argument list such as [3] or an object of parameters such as {"n": 3}`)
  return input
}

/**
 * The coder's assignment note: the subjects, groups, anchors verbatim and a four-line manifest example.
 * The example's known answer, derived by hand: an ordered sequence of 1- and 2-steps summing to n ends
 * in a 1 (ways(n - 1) of them) or a 2 (ways(n - 2)), with ways(0) = ways(1) = 1, so ways(n) = Fib(n + 1)
 * (Fib(1) = Fib(2) = 1). ways(92) = Fib(93) = Fib(91) + Fib(92) = 4660046610375530309 + 7540113804746346429
 * = 12200160415121876738; 7540113804746346429 alone is ways(91).
 */
export function assignmentNote(policy) {
  const [subject] = policy.subjects
  const [file, name] = subject.split("#")
  const reference = `${policy.folder}/${name}.ref${file.slice(file.lastIndexOf("."))}#${name}`
  return [`Challenge (main's reason: ${policy.reason}): NurelCode checks ${policy.subjects.join(", ")} itself. It calls each subject and your independent reference on the same cases and compares every answer; a printed "passed" counts for nothing.`,
    `Required: ${policy.require.map((group) => group === "small" ? `small (every input of a small declared domain, at least ${policy.floor} distinct cases or the whole domain)` : "boundary (thresholds and their neighbours, maxima and the requested input, each judged by a reference within its reach or an expected value)").join("; ")}.`,
    ...policy.anchors.length ? [`Anchors from the brief, checked against the subject and every reference separately (use these parameter names):`, ...policy.anchors.map((anchor) => `- ${show(anchor.input)} -> ${show(anchor.output)}: "${anchor.quote}"`)] : [],
    ...policy.boundaries.length ? [`Requested inputs main named: ${policy.boundaries.map(show).join(", ")}.`] : [],
    `Write the reference from the definition, never from your implementation: a slow enumeration or a closed form in 10 to 30 lines that imports nothing of the subject.${policy.fixed ? " It must already exist unchanged in the base (fixed)." : ""} Then one manifest per subject in ${policy.folder}/, for example:`,
    `{ "subject": "${subject}", "compare": "exact",`,
    `  "domain": { "n": { "int": [0, 12] } },`,
    `  "references": [{ "ref": "${reference}", "formulation": "enumeration", "reach": { "n": [0, 12] } }],`,
    `  "boundary": [{ "input": { "n": 0 } }, { "input": { "n": 92 }, "expected": 12200160415121876738 }] }`,
    `domain kinds: int [lo, hi], bool, choice [...], array { of, length }, string { alphabet, length }; compare: exact, json or { "abs", "rel" }. Write numbers exactly as JSON numbers, any size. workflow_task_test runs the challenge and shows every row and the smallest counterexample; the merge gate runs the same check.`].join("\n")
}

/**
 * The reviewer's table for a challenge: the claim, formulations, anchors, the per-side ledger, rows
 * and gaps from the newest challenge run on the candidate (record, or undefined when none ran yet),
 * and manifest changes against the base.
 */
export function challengeTable(policy, record, { changes = [], independence = [] } = {}) {
  const rows = record?.rows ?? []
  const line = (row) => `| ${row.subject} | ${row.group} | ${row.side ?? "subject"} vs ${row.oracle}${row.formulation ? ` (${row.formulation})` : ""} | ${row.agreed}/${row.compared} of ${row.planned} | ${[row.prefix, row.counterexample && `counterexample ${row.counterexample.input}: subject ${row.counterexample.subject}, oracle ${row.counterexample.oracle}`, row.answer && `answers ${row.answer}`, row.gap && `${row.required ? "GAP" : "gap"}: ${row.gap}`].filter(Boolean).join("; ").replaceAll("|", "/")} |`
  return [`Challenge for this task (main's reason: ${policy.reason}; required: ${policy.require.join(", ")}${policy.fixed ? "; references fixed at the base" : ""}).`,
    ...policy.anchors.length ? ["Anchors quoted from the brief (occurrence is checked, meaning is yours to judge):", ...policy.anchors.map((anchor) => `- ${show(anchor.input)} -> ${show(anchor.output)}: "${anchor.quote}"`)] : ["No anchors: nothing from the user's spec binds the pair's reading."],
    record ? `Newest challenge run on this candidate: ${record.verdict}${record.waived?.length ? ` (${record.waived.length} shortfall${record.waived.length === 1 ? "" : "s"} waived by main: ${record.waived[0].reason})` : ""}${record.witness ? `; ${record.witness}` : ""}.` : "No challenge has run on this candidate yet; the merge gate runs it after your verdict.",
    ...(record?.subjects ?? []).filter((entry) => entry.detail).map((entry) => `- ${entry.subject}: ${entry.verdict}: ${entry.detail}`),
    ...rows.length ? ["| subject | group | side vs oracle | agreed/compared of planned | coverage, witness, gaps |", "|---|---|---|---|---|", ...rows.slice(0, 40).map(line)] : [],
    ...independence.map((entry) => `- ${entry.ref}: ${entry.found ? `statically reaches the subject (${entry.found})` : "no static dependency found (not proof of independence)"}`),
    ...changes.length ? ["Manifest changes against the base (check each is justified by the task's criteria, not by a counterexample):", ...changes.map((change) => `- ${change}`)] : [],
    "Name the smallest input where readings of the claim differ, and check that an anchor covers it."].join("\n")
}

/** What workflow_task_test shows the coder of a challenge record. */
export function challengeReport(record) {
  const failing = record.rows.find((row) => row.counterexample)
  const short = record.rows.filter((row) => row.gap)
  return { verdict: record.verdict,
    rows: record.rows.slice(0, 24).map((row) => clip(`${row.subject} ${row.group}: ${row.side ?? "subject"} vs ${row.oracle}: ${row.agreed}/${row.compared} agree of ${row.planned}${row.prefix ? `, ${row.prefix}` : ""}${row.gap ? `; ${row.required ? "required gap" : "gap"}: ${row.gap}` : ""}`, 700)),
    ...(record.subjects ?? []).some((entry) => entry.detail) ? { problems: record.subjects.filter((entry) => entry.detail).map((entry) => clip(`${entry.subject}: ${entry.verdict}: ${entry.detail}`, 1500)) } : {},
    ...failing ? { counterexample: clip(`${failing.subject} at ${failing.counterexample.input}: subject ${failing.counterexample.subject}, ${failing.oracle} ${failing.counterexample.oracle}`, 800) } : {},
    ...record.witness ? { witness: record.witness } : {},
    ...record.waived?.length ? { waived: `main waived ${record.waived.length} shortfall${record.waived.length === 1 ? "" : "s"} on this candidate: ${record.waived[0].reason}` } : {},
    note: record.verdict === "agreed" && !short.length ? "Every challenge row agreed."
      : record.verdict === "disagreed" ? "Work the counterexample by hand from the brief's definition: fix whichever side is wrong (changing the reference to match needs a reason the reviewer will check), commit, then call workflow_task_test again."
        : record.verdict === "formulation-conflict" ? "Subject and reference agree with each other but not with the brief: both encode the same misreading. Re-read the quoted example, fix both, commit and test again."
          : ["missing", "invalid"].includes(record.verdict) ? "Write or fix the manifest as the problems say, commit, then call workflow_task_test again."
            : "Close each required gap (a reference whose reach covers the cases, an expected value, a domain that fits the ceilings), or ask main to waive it for this candidate with its reason; a waiver never covers a disagreement." }
}
