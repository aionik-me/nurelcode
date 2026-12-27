import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile, stat } from "node:fs/promises"
import { commandHelp } from "../src/help.js"

const front = new URL("../../../README.md", import.meta.url)
const tour = new URL("./docs/showcase/README.md", front)

test("the front page, public notices and product tour link to real guides, sections and media", async () => {
  const headings = new Map()
  for (const page of [front, tour, new URL("NOTICE.md", front), new URL("SECURITY.md", front)]) {
    const markdown = await readFile(page, "utf8")
    for (const [, link] of markdown.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = new URL(link, page)
      if (target.protocol !== "file:") continue
      const anchor = target.hash.slice(1)
      target.hash = ""
      if (!anchor) {
        await stat(target)
        continue
      }
      if (!headings.has(target.href)) {
        const content = await readFile(target, "utf8")
        const names = Array.from(content.matchAll(/^#+ (.+)$/gm), item =>
          item[1].toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replaceAll(" ", "-"))
        headings.set(target.href, new Set(names))
      }
      assert.ok(headings.get(target.href).has(anchor), `Missing section for ${link} in ${page.pathname}`)
    }
  }
})

test("every shell help example on the front page resolves in the CLI", async () => {
  const examples = Array.from((await readFile(front, "utf8")).matchAll(/`nurelcode (help(?: [a-z-]+)*)`/g), item => item[1])
  assert.ok(examples.length)
  for (const example of examples) assert.ok(commandHelp(example.split(" ")).trim(), example)
})
