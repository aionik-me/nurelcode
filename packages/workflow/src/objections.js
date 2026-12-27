import { randomBytes } from "node:crypto"
import { STALE_MS } from "./stale-files.js"

export const OBJECTION_SEVERITIES = Object.freeze(["high", "medium", "low"])
// Evidence one objection may cite: the report tool takes the same (src/council-store.js objectionEntry),
// so a report it took is never refused here after its post is published.
export const OBJECTION_EVIDENCE = 20
export const EVIDENCE_CHARACTERS = 4000
const STATUSES = ["open", "fixed", "overruled"]
const ID = /^obj-[a-f0-9]{8}$/

// The council's pushback (the user's choice B): recorded and shown, never blocking. Main
// fixes or overrules each objection with a reason; an overruled one stays in front of the
// user until they acknowledge it, or until main fixes it after all. An objection from a report
// comes with an id derived from the report, so filing it again returns the filed record.
export async function fileObjection(store, { id, consultation, member, text, severity = "medium", evidence = [] }) {
  if (id !== undefined && !ID.test(id)) throw new Error(`Invalid objection id ${id}`)
  if (!/^[\w.-]{1,80}$/.test(consultation ?? "")) throw new Error("An objection needs its consultation id")
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(member ?? "")) throw new Error("An objection needs the council member's name")
  requireText(text, "objection", 1, 2000)
  if (!OBJECTION_SEVERITIES.includes(severity)) throw new Error(`Unknown severity ${severity}; use ${OBJECTION_SEVERITIES.join(", ")}`)
  if (!Array.isArray(evidence) || evidence.length > OBJECTION_EVIDENCE || evidence.some((item) => typeof item !== "string" || item.length > EVIDENCE_CHARACTERS))
    throw new Error(`Objection evidence is up to ${OBJECTION_EVIDENCE} entries of at most ${EVIDENCE_CHARACTERS} characters each`)
  const name = id ?? `obj-${randomBytes(4).toString("hex")}`
  // Objections filed in one millisecond would list in random id order; seq is the filing order.
  return store.withStoreLock(async (transaction) => {
    const filed = id && await transaction.readRecord(`objections/${name}.json`, { optional: true })
    if (filed && (filed.consultation !== consultation || filed.member !== member || filed.text !== text.trim())) throw new Error(`Objection ${name} exists with different content`)
    if (filed) return filed
    // After the newest: resolved objections are pruned (pruneObjections), so the count is not the order.
    const seqs = await Promise.all((await objectionNames(store)).map((other) => transaction.readRecord(`objections/${other}`, { optional: true }).then((record) => record?.seq, () => 0)))
    const seq = Math.max(0, ...seqs.filter(Number.isSafeInteger)) + 1
    const record = { version: 1, id: name, seq, consultation, member, text: text.trim(), severity, evidence, status: "open", createdAt: Date.now() }
    await transaction.writeRecord(`objections/${name}.json`, record, { exclusive: true })
    return record
  })
}

export async function resolveObjection(store, id, { action, reason, by }) {
  if (!["fixed", "overruled"].includes(action)) throw new Error("Resolve an objection as fixed or overruled")
  requireText(reason, "reason", 10, 2000)
  return changeObjection(store, id, (record) => {
    const refix = record.status === "overruled" && action === "fixed"
    if (record.status !== "open" && !refix) throw new Error(`Objection ${id} is already ${record.status}`)
    return { ...record, status: action, response: { action, reason: reason.trim(), by, at: Date.now() },
      ...refix ? { history: [...record.history ?? [], { ...record.response }] } : {} }
  })
}

export async function acknowledgeObjection(store, id) {
  return changeObjection(store, id, (record) => {
    if (record.status !== "overruled") throw new Error(`Only an overruled objection needs acknowledging; ${id} is ${record.status}`)
    return record.acknowledgedAt ? record : { ...record, acknowledgedAt: Date.now() }
  })
}

// listed: what the user still has to see, open or overruled and not yet acknowledged. Given damaged,
// a record that cannot be read or does not hold together is left out and damaged(id, error) told,
// instead of failing the list.
export async function listObjections(store, { listed = false, damaged } = {}) {
  const all = await Promise.all((await objectionNames(store)).map((name) => store.records("objections").read(name).then((record) => objectionRecord(name, record))
    .catch((error) => {
      if (!damaged) throw error
      damaged(name.slice(0, -5), error)
    })))
  return all.filter((item) => item && (!listed || item.status === "open" || item.status === "overruled" && !item.acknowledgedAt))
    .sort((a, b) => a.seq - b.seq)
}

// Objections dealt with more than STALE_MS ago go: fixed, or overruled and acknowledged by the user.
// An open one, or an overruled one the user has not seen, stays however old. Resolves the ids removed.
export async function pruneObjections(store, { now = Date.now() } = {}) {
  const done = (record) => record.status === "fixed" ? record.response.at : record.status === "overruled" && record.acknowledgedAt ? Math.max(record.response.at, record.acknowledgedAt) : undefined
  const old = (await listObjections(store, { damaged: () => {} })).filter((record) => now - (done(record) ?? now) > STALE_MS)
  return store.withStoreLock(async (transaction) => {
    // Read again under the lock: one changed since it was listed stays.
    const current = await Promise.all(old.map((record) => transaction.readRecord(`objections/${record.id}.json`, { optional: true })))
    const gone = old.filter((record, index) => current[index] && done(current[index]) === done(record)).map((record) => record.id)
    await Promise.all(gone.map((id) => store.records("objections").remove(`${id}.json`)))
    return gone
  })
}

export function objectionLine(item) {
  return `${item.id} ${item.severity} from ${item.member}: ${clip(item.text, 140)}${item.status === "overruled" ? ` (overruled: ${clip(item.response.reason, 80)})` : ""}`
}

async function changeObjection(store, id, change) {
  if (!ID.test(id ?? "")) throw new Error(`Unknown objection ${id}`)
  return store.withStoreLock(async (transaction) => {
    const record = await transaction.readRecord(`objections/${id}.json`, { optional: true })
    if (!record) throw new Error(`Unknown objection ${id}`)
    const next = change(record)
    if (next !== record) await transaction.writeRecord(`objections/${id}.json`, next)
    return next
  })
}

// A record that does not hold together is damaged: listing it would show whatever bytes it holds as an objection.
function objectionRecord(name, record) {
  const valid = record?.version === 1 && record.id === name.slice(0, -5) && Number.isSafeInteger(record.seq) && STATUSES.includes(record.status)
    && OBJECTION_SEVERITIES.includes(record.severity) && typeof record.member === "string" && typeof record.text === "string"
    && (record.status === "open" || typeof record.response?.reason === "string")
  if (!valid) throw new Error(`Damaged objection record ${name.slice(0, -5)}`)
  return record
}

async function objectionNames(store) {
  return (await store.records("objections").list({ namesOnly: true })).filter((name) => ID.test(name.slice(0, -5)))
}

function requireText(value, label, min, max) {
  if (typeof value !== "string" || value.trim().length < min || value.length > max) throw new Error(`The ${label} must be ${min}-${max} characters`)
}

function clip(text, length) {
  return text.length <= length ? text : `${text.slice(0, length - 1)}…`
}
