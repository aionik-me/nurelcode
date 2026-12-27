// NurelCode's built-in challenge adapter for JavaScript and TypeScript subjects (src/challenge-run.js):
// run under the task's frozen interpreter prefix, it imports path#export from the unchanged checkout,
// calls it once per case the parent wrote, in the parent's order, and appends one answer line per case
// id to the parent's answers file. Answers are canonical: every integral number and BigInt is an
// exact decimal string ({ "$int": "…" }), so a count past 2^53 is compared exactly. An answer past
// the byte ceiling is reported by its size, never written. The parent counts and compares; nothing
// this process prints is evidence.
// argv: module file, export name, cases file, answers file, answer byte ceiling, run nonce.
import { closeSync, createReadStream, openSync, writeSync } from "node:fs"
import { createInterface } from "node:readline"
import { pathToFileURL } from "node:url"

const [file, name, cases, answers, limit, nonce] = process.argv.slice(2)
const loaded = await import(pathToFileURL(file).href)
// A CommonJS module's names may sit only on its default export.
const subject = name === "default" ? loaded.default : loaded[name] ?? loaded.default?.[name]
if (typeof subject !== "function") {
  process.stderr.write(`${file} exports no function named ${name}\n`)
  process.exit(3)
}
const out = openSync(answers, "a")
for await (const line of createInterface({ input: createReadStream(cases), crlfDelay: Infinity })) {
  if (!line) continue
  const item = JSON.parse(line)
  const answer = await Promise.resolve().then(() => subject(...item.args.map(decode)))
    .then((value) => ({ value: encode(value, 0) }), (error) => ({ error: String(error?.message ?? error).slice(0, 500) }))
    .catch((error) => ({ error: `the answer cannot be compared: ${String(error?.message ?? error).slice(0, 400)}` }))
  const text = JSON.stringify({ nonce, id: item.id, ...answer })
  const bytes = Buffer.byteLength(text)
  writeSync(out, `${bytes > Number(limit) ? JSON.stringify({ nonce, id: item.id, oversized: bytes }) : text}\n`)
}
closeSync(out)

function decode(value) {
  if (Array.isArray(value)) return value.map(decode)
  if (!value || typeof value !== "object") return value
  if (typeof value.$int === "string") return Number.isSafeInteger(Number(value.$int)) ? Number(value.$int) : BigInt(value.$int)
  if (typeof value.$float === "string") return Number(value.$float)
  if (value.$undefined === true) return undefined
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decode(item)]))
}

function encode(value, depth) {
  if (depth > 64) throw new Error("the answer is nested too deeply")
  if (typeof value === "bigint") return { $int: value.toString() }
  if (typeof value === "number") return !Number.isFinite(value) ? { $float: String(value) } : Number.isInteger(value) ? { $int: BigInt(value).toString() } : value
  if (value === null || typeof value === "string" || typeof value === "boolean") return value
  if (value === undefined) return { $undefined: true }
  if (Array.isArray(value) || ArrayBuffer.isView(value) && !(value instanceof DataView)) return Array.from(value, (item) => encode(item, depth + 1))
  if (value instanceof Map) return { $map: [...value].map(([key, item]) => [encode(key, depth + 1), encode(item, depth + 1)]) }
  // A set's order is not part of its value: its members sort by their canonical text, as the Python adapter sorts them.
  if (value instanceof Set) return { $set: [...value].map((item) => encode(item, depth + 1)).sort((left, right) => JSON.stringify(left) < JSON.stringify(right) ? -1 : 1) }
  if (typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encode(item, depth + 1)]))
  throw new Error(`a ${typeof value} has no comparable value`)
}
