import { test } from "node:test"
import assert from "node:assert/strict"
import { parseBinaryPlist, parseXmlPlist, unarchiveFont } from "../src/plist.js"
import { archivedFont, binaryPlist } from "./fixtures/font-files.js"

test("XML property lists read as defaults export prints them: dicts, arrays, values, entities and data", () => {
  const value = parseXmlPlist(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Name</key><string>Tom &amp; Jerry &lt;3 &#x2603;</string>
  <key>Empty</key><string/>
  <key>Count</key><integer>-3</integer><key>Size</key><real>12.5</real>
  <key>On</key><true/><key>Off</key><false/>
  <key>List</key><array><string>a</string><dict/><array/></array>
  <key>Blob</key><data>
    aGVs
    bG8=
  </data>
</dict></plist>`)
  assert.deepEqual({ ...value, Blob: value.Blob.toString() }, { Name: "Tom & Jerry <3 ☃", Empty: "", Count: -3, Size: 12.5, On: true, Off: false, List: ["a", {}, []], Blob: "hello" })
})

test("malformed or oversized property lists give undefined, never a throw", () => {
  for (const text of [undefined, "", "not xml", "<plist><dict><key>a</key></dict></plist>", "<plist><dict><string>x</string></dict></plist>", "<plist><foo>1</foo></plist>",
    `<plist>${"<array>".repeat(100)}${"</array>".repeat(100)}</plist>`, `<plist><string>${"x".repeat(9 * 1024 * 1024)}</string></plist>`])
    assert.equal(parseXmlPlist(text), undefined, String(text).slice(0, 40))
  for (const buffer of [undefined, Buffer.from("bplist00"), Buffer.alloc(64), Buffer.concat([Buffer.from("bplist00"), Buffer.alloc(40, 0xff)])])
    assert.equal(parseBinaryPlist(buffer), undefined)
})

test("an archived NSFont gives its PostScript name and size; other archives give undefined", () => {
  assert.deepEqual(unarchiveFont(archivedFont("SFMono-Regular", 11)), { name: "SFMono-Regular", size: 11 })
  assert.deepEqual(parseBinaryPlist(binaryPlist({ a: [1, 2.5, true, "x"], b: { uid: 3 } })), { a: [1, 2.5, true, "x"], b: { uid: 3 } })
  assert.equal(unarchiveFont(binaryPlist({ $objects: ["$null"], $top: { root: { uid: 0 } } })), undefined)
  assert.equal(unarchiveFont(Buffer.from("nope")), undefined)
})
