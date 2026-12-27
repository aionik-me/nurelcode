import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { testBrowser } from "./fixtures/browser.js"
import { removeLast } from "./fixtures/remove-last.js"

test("real-browser tests ignore a cached macOS headless shell unless NURELCODE_BROWSER names it", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "nurel-test-browser-"))
  removeLast(t, home)
  const browser = path.join(home, "Library/Caches/ms-playwright/chromium_headless_shell-9999/chrome-headless-shell-mac-arm64/chrome-headless-shell")
  await mkdir(path.dirname(browser), { recursive: true })
  await writeFile(browser, "discovery fixture; never execute\n", { mode: 0o755 })
  assert.equal(await testBrowser({ HOME: home }, "darwin"), undefined)
  assert.equal(await testBrowser({ HOME: home, NURELCODE_BROWSER: browser }, "darwin"), browser, "naming a browser opts in")
})

test("an explicit browser enables real-browser tests on any host, and nothing else does off Linux", async () => {
  for (const platform of ["darwin", "win32", "freebsd"]) {
    assert.equal(await testBrowser({ NURELCODE_BROWSER: process.execPath }, platform), process.execPath)
    assert.equal(await testBrowser({ PATH: path.dirname(process.execPath) }, platform), undefined)
  }
})

test("Linux real-browser tests retain explicit browser discovery", async () => {
  assert.equal(await testBrowser({ NURELCODE_BROWSER: process.execPath }, "linux"), process.execPath)
  assert.equal(await testBrowser({ NURELCODE_BROWSER: "/nonexistent/nurel-test-browser" }, "linux"), undefined)
})

test("the real host takes an explicit browser whatever its platform", async () => {
  assert.equal(await testBrowser({ NURELCODE_BROWSER: process.execPath }), process.execPath)
})
