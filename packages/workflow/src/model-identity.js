import { createHash } from "node:crypto"

// A model's identity and type, as its server reports them, apart from the names the registry, a
// server's alias or a gateway give it. The team's inference servers swap models under one name and
// rename a model they keep, so anything NurelCode learns about a model (outcomes, thinking, vision,
// tool-call syntax, effort levels) follows what the server runs, not what it is called. A library.
//
// A registry model keeps it as served (src/registry.js validates it), recorded by model sync:
// - identity: what the server runs whatever it is called: a weights file's full path (llama.cpp's
//   model_path, SGLang's and vLLM's root) with a hash of the weights' metadata where the server
//   reports it (PATH#HASH), an Ollama digest (digest:...), a llama.cpp model's metadata alone
//   (meta:...), or for a gateway alias its display name, else the alias it was first seen as, which
//   a rename keeps. Absent when the server says nothing beyond the name.
// - family: the family the server names (a gateway's family, Ollama's details.family).
// - thinks, vision: what the server says the model does now (llama.cpp's chat template and
//   modalities); type changes are read from them.
// - replaced: the model this one took the name over from (its identity, else its id). Without it,
//   records kept by name alone (outcomes recorded before identities) still describe this model.

/**
 * The served record of a model a server lists, from what it reports beyond the name; undefined when
 * it reports nothing. weights: a weights path; digest: an Ollama digest; meta: llama.cpp's /v1/models
 * meta (the loaded weights' sizes); family: a family the server names; thinks, vision: booleans the
 * server's own metadata gives.
 * @param {{ weights?: unknown, digest?: unknown, meta?: unknown, family?: unknown, thinks?: unknown, vision?: unknown }} report
 */
export function servedRecord(report) {
  const path = typeof report.weights === "string" && report.weights.replace(/[\\/]+$/, "") ? report.weights.replace(/[\\/]+$/, "") : undefined
  const digest = typeof report.digest === "string" && /^(?:sha256:)?[a-f0-9]{16,}$/i.test(report.digest) ? `digest:${report.digest.replace(/^sha256:/i, "").slice(0, 16).toLowerCase()}` : undefined
  // The fields of llama.cpp's meta that describe the weights, so another model differs in some; fields
  // a newer build adds are left out, so an upgrade is no other model.
  const sizes = Object.fromEntries(META.filter((key) => Number.isFinite(report.meta?.[key])).map((key) => [key, report.meta[key]]))
  const hash = Object.keys(sizes).length ? sha(JSON.stringify(sizes)) : undefined
  // Weights are told apart by everything reported about them: two files of one name in two folders,
  // or one file replaced by other weights, are two models; the same file under a new alias is one. A
  // path too long to keep whole keeps its file name and a hash of all of it.
  const whole = path && `${path}${hash ? `#${hash}` : ""}`
  const weights = whole && (whole.length <= 200 ? whole : `${path.split(/[\\/]/).at(-1).slice(-120)}#${sha(whole)}`)
  const identity = [weights, digest, hash && `meta:${hash}`].find((value) => value && value.length <= 200 && !/[\p{C}]/u.test(value))
  const family = typeof report.family === "string" && FAMILY.test(report.family) ? report.family.toLowerCase() : undefined
  const record = { ...(identity ? { identity } : {}), ...(family ? { family } : {}),
    ...(typeof report.thinks === "boolean" ? { thinks: report.thinks } : {}), ...(typeof report.vision === "boolean" ? { vision: report.vision } : {}) }
  return Object.keys(record).length ? record : undefined
}

const FAMILY = /^[a-z0-9][a-z0-9._-]{0,47}$/i
const META = ["vocab_type", "n_vocab", "n_ctx_train", "n_embd", "n_params", "size"]
const WEIGHTS_HASH = /#([a-f0-9]{16})$/

const sha = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16)

// What an identity is read from: a weights name, an Ollama digest or llama.cpp's metadata.
const kind = (identity) => /^(digest|meta):/.exec(identity)?.[1] ?? "name"

/**
 * The name an identity gives a model, for reading its family: a weights file's name without its
 * folders or hash, else the identity as it is; undefined for a digest or metadata alone, which name
 * nothing.
 */
export function weightsName(identity) {
  if (!identity || kind(identity) !== "name") return undefined
  return identity.replace(WEIGHTS_HASH, "").split(/[\\/]/).at(-1) || undefined
}

/**
 * What changed between the served record the registry has (before) and what a server reports now
 * (after): undefined when nothing did; { quiet } when only something not known before is new (the
 * first record, a family or a type the server did not say); { replaced } when another model runs
 * under the name; { retyped: { thinks?, vision? } } when the same model's type changed, each the new value.
 */
export function servedChange(before, after) {
  if (!after) return undefined
  // Identities read another way (a server upgraded to report its weights file) cannot be compared.
  if (before?.identity && after.identity && kind(before.identity) === kind(after.identity) && before.identity !== after.identity) return { replaced: true }
  const retyped = Object.fromEntries(["thinks", "vision"].filter((key) => typeof before?.[key] === "boolean" && typeof after[key] === "boolean" && before[key] !== after[key])
    .map((key) => [key, after[key]]))
  if (Object.keys(retyped).length) return { retyped }
  return JSON.stringify(mergedServed(before, after)) === JSON.stringify(before ?? null) ? undefined : { quiet: true }
}

/**
 * The served record to save: what the server reports now over what was known; after another model
 * took the name over (replaced: the identity or id it had), what was known goes and replaced says so.
 */
export function mergedServed(before, after, replaced) {
  if (replaced) return { ...after, replaced: replaced.slice(0, 200) }
  return { ...before, ...after }
}

/**
 * A model's identity, by which outcomes, tuning overlays and anything else learned about a model
 * are kept: its served identity, else for a gateway role the alias serving it now and otherwise the
 * id its server names it by. Undefined for a model with no id (not discovered yet).
 */
export function modelIdentity(provider, model) {
  if (model?.served?.identity) return model.served.identity
  if (provider?.kind === "nurel" && model?.gateway?.role) return model.gateway.serves ?? undefined
  return model?.id ?? undefined
}

/**
 * The words that name a model's family, for what follows a family (the tool-call syntaxes its
 * template writes, the effort levels its template reads): the family its server names, its weights'
 * file name, and the name it is served by, unless another model took that name over (replaced), when
 * the name says nothing about the model behind it; an Ollama tag pulled again is still its library's
 * name. A gateway's names are its own and current: a role's alias serving it, an alias's display
 * name. "" when nothing names it.
 */
export function identityText(provider, model) {
  const served = model?.served
  const descriptive = weightsName(served?.identity)
  const trusted = !served?.replaced || kind(served.identity ?? "") === "digest"
  const name = provider?.kind === "nurel" ? model?.gateway?.role ? model.gateway.serves : model?.name ?? model?.id : trusted ? model?.id : undefined
  return [...new Set([served?.family, descriptive, name].filter((word) => typeof word === "string" && word))].join(" ")
}

/** The key the team's record (src/team-outcomes.js learnedModels) keeps a model's outcomes under. */
export const learnedKey = (identity) => `identity:${identity}`

/** What the team's record says about the model a reference names in registry now, never one that had its name before. */
export function learnedFor(learned, registry, reference) {
  const split = reference.indexOf("/")
  const provider = registry.providers[reference.slice(0, split)]
  const identity = modelIdentity(provider, provider?.models[reference.slice(split + 1)])
  return identity ? learned[learnedKey(identity)] : undefined
}

/** Whether two registry models run the same model: by identity where both know one, else by id. */
export function sameModel(left, right) {
  if (left?.served?.identity && right?.served?.identity) return left.served.identity === right.served.identity
  return Boolean(left?.id) && left.id === right?.id
}

/**
 * A served identity as people read it: a weights file by its path, a digest or metadata hash by what
 * it is. other: the identity it is said beside; where both read alike (one file replaced by other
 * weights), each names its weights' hash.
 */
export function describeIdentity(identity, other) {
  if (!identity) return "an unnamed model"
  if (identity.startsWith("digest:")) return `the build with digest ${identity.slice(7)}`
  if (identity.startsWith("meta:")) return "other weights"
  const plain = identity.replace(WEIGHTS_HASH, "")
  return other && other !== identity && other.replace(WEIGHTS_HASH, "") === plain && WEIGHTS_HASH.test(identity) ? `${plain} (weights ${WEIGHTS_HASH.exec(identity)[1].slice(0, 8)})` : plain
}
