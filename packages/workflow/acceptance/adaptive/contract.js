// Development replays only. Use the exact data contracts of the reviewed kit.
// No Python module, command, URL or model from the input is ever invoked.
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

export const protocol = "nurel.adaptive/v1"
export const maxBytes = 1_048_576

export const c1 = "interop-c1"

// Keep numeric spelling metadata outside the value being hashed. A raw 1.0
// can be a Connect tuning parameter, but cannot be an elapsed time of 1 ms.
const decimalFields = new WeakMap()

export function contracts(profile) {
  const read = (name, hash) => {
    const bytes = readFileSync(new URL("./schemas/" + name, import.meta.url))
    if (createHash("sha256").update(bytes).digest("hex") !== hash) throw new Error(`Expected the reviewed adaptive v1 schema for ${name}`)
    return JSON.parse(bytes)
  }
  const wire = read("input.schema.json", "129ae060feb4d8ca61c27ebbc86f6bf0cc4cf9e0e6c95fe4cde4a03488ab335f")
  const ledger = profile === c1 && read("c1-export.json", "cff7b1938ecf611572ecf1975fac90f52655a23375daeee130202c56f7115d89")
  const validate = (shape) => (value) => matches(value, shape, shape.$defs ?? wire.$defs)
  return {
    profile,
    ledger: ledger && validate(ledger),
    input: validate(wire.$defs.input),
    output: validate(wire.$defs.output),
    connect: validate(read("connect-v1.schema.json", "4e4c6168d660c92f9b750821a30b04c97ed5726051dceab20d5a6896c0148f26")),
    plan: validate(read("plan.schema.json", "59dcaec34f55960d700ea033b3c848f1351194195e44eb23d721730a0b2c30be")),
    row: validate(read("row.schema.json", "8f50487a887a6dcb832bd552ad32a6df583942af0451afd48bf5a22b15be9277")),
  }
}

// Only the pinned schema subset above. Never evaluate a pattern supplied in a packet.
function matches(value, shape, defs, decimal = false) {
  if (shape.$ref) return matches(value, defs[shape.$ref.split("/").at(-1)], defs, decimal)
  if (shape.oneOf) return shape.oneOf.filter((option) => matches(value, option, defs, decimal)).length === 1
  if (Object.hasOwn(shape, "const") && value !== shape.const || shape.enum && !shape.enum.includes(value)) return false
  const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value
  const types = Array.isArray(shape.type) ? shape.type : [shape.type]
  if (shape.type && !types.includes(type) && !(types.includes("integer") && !decimal && Number.isSafeInteger(value))) return false
  if (type === "object") {
    if (shape.required?.some((key) => !Object.hasOwn(value, key))) return false
    return Object.keys(value).every((key) => {
      if (shape.propertyNames && !matches(key, shape.propertyNames, defs)) return false
      const field = Object.hasOwn(shape.properties ?? {}, key) ? shape.properties[key] : shape.additionalProperties
      return typeof field === "object" ? matches(value[key], field, defs, decimalFields.get(value)?.has(key)) : field !== false
    })
  }
  if (type === "array") return !(value.length < shape.minItems || value.length > shape.maxItems)
    && (!shape.uniqueItems || new Set(value.map(canonical)).size === value.length)
    && (!shape.items || value.every((item, i) => matches(item, shape.items, defs, decimalFields.get(value)?.has(String(i)))))
  if (type === "number") return Number.isFinite(value) && !(value < shape.minimum || value > shape.maximum)
  if (type === "string") {
    if (value.length < shape.minLength || value.length > shape.maxLength) return false
    if (shape.format === "uri" && !URL.canParse(value)) return false
    if (shape.format === "date-time" && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/i.test(value) || !Number.isFinite(Date.parse(value)))) return false
    if (shape.pattern && !new RegExp(shape.pattern).test(value)) return false
  }
  return true
}

export class Hold extends Error {}

export function requireFact(value, reason) {
  if (!value) throw new Hold(reason)
}

// JSON.parse overwrites duplicate keys. Check decoded names, including escaped spellings,
// before accepting a ledger. The JSON parser itself checks delimiters and syntax.
export function parseLine(bytes, profile) {
  requireFact(bytes.length <= maxBytes, "input_too_large")
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  const parsed = JSON.parse(text, profile === c1 ? preserveIntegers : undefined)
  const stack = []
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}[\]]|-?[0-9.eE+-]+/g)) {
    if (/^[-0-9]/.test(token)) {
      const value = Number(token)
      requireFact(Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER, "invalid_number")
      if (profile === c1) {
        requireFact(token.length <= 96 && decimal(token) === decimal(String(value)), "ambiguous_number")
        continue
      }
      // Legacy Python keeps 1.0 distinct from 1 and spells very small exponents differently.
      // Neither can be silently normalized when the numeric spelling changes a ticket.
      if (/[.eE]/.test(token)) requireFact(!Number.isInteger(value) && Math.abs(value) >= 0.0001, "ambiguous_number")
      continue
    }
    if (token === "{" || token === "[") {
      requireFact(stack.length < 64, "too_deep")
      stack.push(token === "{" ? new Set() : null)
    }
    if (token === "}" || token === "]") stack.pop()
    if (profile === c1 && token.startsWith('"')) {
      const decoded = JSON.parse(token.endsWith(":") ? token.slice(0, -1) : token)
      requireFact(!/[\ud800-\udfff]/u.test(decoded), "invalid_string")
    }
    if (!token.endsWith(":")) continue
    const key = JSON.parse(token.slice(0, -1))
    requireFact(!stack.at(-1)?.has(key), "duplicate_key")
    stack.at(-1)?.add(key)
  }
  return parsed
}

function preserveIntegers(key, value, context) {
  if (typeof value === "number" && /[.eE]/.test(context.source)) {
    if (!decimalFields.has(this)) decimalFields.set(this, new Set())
    decimalFields.get(this).add(key)
  }
  return value
}

// Compare decimal values exactly, including digits lost to binary64 rounding.
function decimal(token) {
  const [mantissa, power = "0"] = token.toLowerCase().split("e")
  requireFact(Math.abs(Number(power)) <= 512, "unsafe_exponent")
  const [integer, fraction = ""] = mantissa.split(".")
  const digits = BigInt(integer + fraction).toString()
  if (digits === "0") return "0"
  const significant = digits.replace(/0+$/, "")
  return significant + "e" + (Number(power) - fraction.length + digits.length - significant.length)
}

// Unicode scalar order differs from UTF-16 order for supplementary keys.
function scalarOrder(a, b) {
  if (/^[\x00-\x7f]*$/.test(a) && /^[\x00-\x7f]*$/.test(b)) return a < b ? -1 : a === b ? 0 : 1
  return Buffer.compare(Buffer.from(a), Buffer.from(b))
}

// Adaptive v1 uses sorted, compact ASCII JSON. Keep this separate from NurelCode's
// order-sensitive recordDigest. A different number encoding cannot match a ticket.
export function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]"
  if (value && typeof value === "object") return "{" + Object.keys(value).sort(scalarOrder).map((key) => canonical(key) + ":" + canonical(value[key])).join(",") + "}"
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"))
}

export function digest(value) {
  return createHash("sha256").update(canonical(value)).digest("hex")
}
