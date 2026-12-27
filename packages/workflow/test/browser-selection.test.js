import { test } from "node:test"
import assert from "node:assert/strict"
import { access, mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { findBrowser, openPage } from "../src/app-view.js"
import { removeLast } from "./fixtures/remove-last.js"

test("macOS ignores cached application bundles when no headless shell is installed", async (t) => {
  const home = await fixture(t)
  await browserFile(path.join(home, "Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium"))
  await browserFile(path.join(home, ".cache/ms-playwright/chromium-1248/chrome-mac/Chromium.app/Contents/MacOS/Chromium"))
  assert.equal(await findBrowser({ HOME: home }, "darwin"), undefined)
})

test("macOS selects the newest cached headless shell instead of an application bundle", async (t) => {
  const home = await fixture(t)
  const cache = path.join(home, "Library/Caches/ms-playwright")
  await browserFile(path.join(cache, "chromium-9999/chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium"))
  await browserFile(path.join(cache, "chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell"))
  const latest = path.join(cache, "chromium_headless_shell-1249/chrome-headless-shell-mac-arm64/chrome-headless-shell")
  await browserFile(latest)
  assert.equal(await findBrowser({ HOME: home }, "darwin"), latest)
})

test("macOS finds an x64 headless shell in the configured XDG cache", async (t) => {
  const home = await fixture(t)
  const cache = path.join(home, "custom-cache")
  const browser = path.join(cache, "ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-x64/chrome-headless-shell")
  await browserFile(browser)
  assert.equal(await findBrowser({ HOME: home, XDG_CACHE_HOME: cache }, "darwin"), browser)
})

test("an explicit standalone shell and a link to it remain selectable", async (t) => {
  const home = await fixture(t)
  const browser = path.join(home, "chrome-headless-shell")
  await browserFile(browser)
  await symlink(browser, path.join(home, "selected-browser"))
  for (const file of [browser, path.join(home, "selected-browser")])
    assert.equal(await findBrowser({ HOME: home, NURELCODE_BROWSER: file }, "darwin"), file)
})

test("an explicit browser cannot select an application bundle or a link to one", async (t) => {
  const home = await fixture(t)
  const browser = path.join(home, "Chrome.APP/Contents/MacOS/Chrome")
  await browserFile(browser)
  await symlink(browser, path.join(home, "chrome-headless-shell"))
  for (const file of [browser, path.join(home, "chrome-headless-shell")])
    await assert.rejects(findBrowser({ HOME: home, NURELCODE_BROWSER: file }, "darwin"), /application bundle.*chrome-headless-shell/i)
})

test("a cached headless shell cannot link into an application bundle", async (t) => {
  const home = await fixture(t)
  const browser = path.join(home, "Chrome.app/Contents/MacOS/Chrome")
  const cached = path.join(home, "Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell")
  await browserFile(browser)
  await mkdir(path.dirname(cached), { recursive: true })
  await symlink(browser, cached)
  await assert.rejects(findBrowser({ HOME: home }, "darwin"), /application bundle.*chrome-headless-shell/i)
})

test("a direct page launch refuses application bundles before starting a process", async (t) => {
  const home = await fixture(t)
  const browser = path.join(home, "Chrome.app/Contents/MacOS/Chrome")
  await browserFile(browser)
  await symlink(browser, path.join(home, "chrome-headless-shell"))
  for (const file of [browser, path.join(home, "chrome-headless-shell")])
    await assert.rejects(openPage("http://127.0.0.1/", { browser: file, deadline: Date.now() + 1000 }, () => assert.fail("a refused browser must never open a page")), /application bundle.*chrome-headless-shell/i)
})

test("a refused custom launcher is stopped and its temporary profile is removed", async (t) => {
  const home = await fixture(t)
  const command = path.join(home, "Chrome.app/Contents/MacOS/Chrome")
  await browserFile(command)
  await symlink(command, path.join(home, "chrome-headless-shell"))
  const state = { stops: 0, profile: undefined }
  await assert.rejects(openPage("http://127.0.0.1/", { browser: {
    launch: async (args) => {
      state.profile = args.find((arg) => arg.startsWith("--user-data-dir=")).slice("--user-data-dir=".length)
      return { command: "chrome-headless-shell", args, env: { PATH: home }, stop: async () => { state.stops++ } }
    },
  }, deadline: Date.now() + 1000 }, () => assert.fail("a refused browser must never open a page")), /application bundle.*chrome-headless-shell/i)
  assert.equal(state.stops, 1)
  await assert.rejects(access(state.profile), { code: "ENOENT" })
})

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-browser-selection-"))
  removeLast(t, directory)
  return directory
}

async function browserFile(file) {
  await mkdir(path.dirname(file), { recursive: true })
  // Discovery only checks the path. This fixture must never execute a browser.
  await writeFile(file, "private discovery fixture\n", { mode: 0o755 })
}
