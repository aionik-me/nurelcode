import fs from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import path from "node:path"

// Counts actual filesystem work, delegating every operation to the builtin.
// Keep CPU measurements separate from these diagnostic wrappers.
export async function withFileCalls(directory, action, names = ["readFile", "lstat", "realpath", "readdir"]) {
  const original = Object.fromEntries(names.map((name) => [name, fs[name]]))
  const calls = Object.fromEntries(names.map((name) => [name, 0]))
  try {
    for (const name of names) fs[name] = (...args) => {
      if (typeof args[0] === "string" && (args[0] === directory || args[0].startsWith(`${directory}${path.sep}`))) calls[name]++
      return original[name](...args)
    }
    syncBuiltinESMExports()
    return { result: await action(), calls }
  } finally {
    for (const name of names) fs[name] = original[name]
    syncBuiltinESMExports()
  }
}
