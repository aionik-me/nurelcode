import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"

// A rejection nothing handled once ended NurelCode with Node's own report drawn on the loading
// screen's alternate screen, which vanished with it.
test("a rejection nothing handled gives the terminal back first, then says what it was and exits 1", async () => {
  const script = `import { endOnUnhandled } from ${JSON.stringify(new URL("../src/unhandled.js", import.meta.url).href)}
    endOnUnhandled(() => process.stderr.write("terminal given back\\n"))
    Promise.reject(new Error("boom"))
    setTimeout(() => process.stderr.write("still running\\n"), 2000)`
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] })
  const stderr = []
  child.stderr.on("data", (chunk) => stderr.push(chunk))
  const [code] = await once(child, "close")
  const text = Buffer.concat(stderr).toString()
  assert.equal(code, 1)
  assert.match(text, /^terminal given back\nNurelCode stopped on an error nothing handled: Error: boom\n {4}at /)
  assert.doesNotMatch(text, /still running/)
})
