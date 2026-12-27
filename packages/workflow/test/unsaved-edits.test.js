import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createBuffer } from "../src/ui/editor-model.js"
import { unsavedEdits, keepEdits, readEdits } from "../src/ui/unsaved-edits.js"

const editorOf = (file, text) => {
  const buffer = createBuffer(file.text)
  if (text !== undefined) buffer.setText(text)
  return { file, buffer }
}

test("the open file has unsaved edits only while its text differs from the saved text", () => {
  assert.equal(unsavedEdits(undefined), undefined, "no editor open")
  assert.equal(unsavedEdits(editorOf({ path: "a.txt", text: "one" })), undefined)
  assert.equal(unsavedEdits(editorOf({ path: "a.txt", text: "one" }, "two")), "a.txt")
  assert.equal(unsavedEdits(editorOf({ path: "a.txt", text: "one" }, "one")), undefined, "edited back to the saved text")
})

test("unsaved edits outlive a reload or quit, kept for the project they belong to, and go once saved", (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), "nurel-unsaved-"))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const memory = { editor: editorOf({ path: "src/a.js", text: "saved" }, "edited\ntext") }
  keepEdits(folder, "/work/project", memory)
  assert.deepEqual(readEdits(folder, "/work/project"), { path: "src/a.js", text: "edited\ntext" })
  assert.equal(readEdits(folder, "/work/other"), undefined, "another project's edits are not offered")
  // Restarted, the Files panel never opened: what was kept stays kept through the next quit.
  keepEdits(folder, "/work/project", { editor: undefined, recovered: readEdits(folder, "/work/project") })
  assert.deepEqual(readEdits(folder, "/work/project"), { path: "src/a.js", text: "edited\ntext" })
  keepEdits(folder, "/work/project", { editor: editorOf({ path: "src/a.js", text: "saved" }) })
  assert.equal(readEdits(folder, "/work/project"), undefined, "saved or discarded, nothing is kept")
  assert.equal(readdirSync(path.join(folder, "unsaved-edits")).length, 0)
  keepEdits(path.join(folder, "missing", "deeper"), "/work/project", { editor: undefined })
  assert.equal(existsSync(path.join(folder, "missing")), false, "nothing to keep writes nothing")
})
