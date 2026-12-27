import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer, request } from "node:http"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { openPage } from "../src/app-view.js"
import { galleryModel, listPage, parseQuery } from "../src/gallery-model.js"
import { galleryPage } from "../src/gallery-page.js"
import { galleryData, startGallery } from "../src/gallery-server.js"
import { findFFmpeg } from "../src/plugins/ffmpeg/install.js"
import { recordShot, saveClip, saveFrames } from "../src/screenshots.js"
import { decodePNG } from "../src/png.js"
import { webLook } from "../src/web-look.js"
import { testBrowser } from "./fixtures/browser.js"
import { solidPNG } from "./fixtures/solid-png.js"

async function project(t, fields) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-gallery-keys-")))
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const png = solidPNG(16, 9, [80, 90, 100])
  const ids = []
  const madeAt = Date.now()
  for (const [index, item] of fields.entries()) {
    const saved = await saveFrames(workspace, [png])
    const id = path.basename(saved.files[0], ".png")
    await recordShot(workspace, id, { source: "image", agent: "nurel", madeAt: madeAt + index, ...item })
    ids.push(id)
  }
  return { workspace, ids }
}

test("a filtered gallery's initial HTML counts active filters before any client reload", async (t) => {
  const setup = await project(t, [{ kind: "image", file: "a.png", warning: "check this" }])
  const data = await galleryData(setup.workspace)
  const model = galleryModel(data)
  const look = await webLook()
  for (const [search, expected] of [["kind=image&problems=1", "Filters (2)"], ["view=assets&order=oldest", "Filters"]]) {
    const query = parseQuery(new URLSearchParams(search), model.home)
    const html = galleryPage({ data, model, page: listPage(model, query), query, full: new Set(), token: "test", workspace: setup.workspace,
      look, motions: new Map(), tag: "r1", zone: "UTC" })
    assert.equal(/id="fbtn"[^>]*>([^<]+)/.exec(html)[1], expected)
  }
})

const browser = await testBrowser()
const installed = await findFFmpeg().catch(() => undefined)
const browserTest = { skip: !browser && "no Linux Chromium on this machine", timeout: 120000 }

test("keyboard and viewer navigation skip a closed film draft, and opening it hydrates and includes it", browserTest, async (t) => {
  const setup = await project(t, [
    { kind: "video", file: "following.mp4", plan: { plan: "Following", number: 1 } },
    { kind: "image", file: "first-draft.png", storyboard: "First", purpose: "draft" },
    { kind: "video", file: "first.mp4", plan: { plan: "First", number: 1 } },
  ])
  const gallery = await startGallery({ workspace: setup.workspace })
  t.after(() => gallery.close())
  const report = await openPage(`${gallery.url}&view=films`, { browser, width: 1280, height: 800, deadline: Date.now() + 100000 }, async (session) => {
    const value = pageValue(session)
    const [following, draft, first] = setup.ids
    await waitFor(() => value("!document.body.classList.contains('busy') && document.querySelectorAll('main article.shot').length === 3"))
    const focus = (id) => value(`document.getElementById(${JSON.stringify(id)}).tabIndex=-1;document.getElementById(${JSON.stringify(id)}).focus()`)
    const active = () => value("document.activeElement.id")
    assert.equal(await value(`document.getElementById(${JSON.stringify(draft)}).closest('details').open`), false)
    await focus(first)
    await press(session, "j")
    assert.equal(await active(), following, "j skips a draft hidden in closed details")
    await press(session, "k")
    assert.equal(await active(), first, "k skips it in reverse too")

    await value("document.querySelector('details.drafts > summary').click()")
    await waitFor(() => value(`!document.getElementById(${JSON.stringify(draft)}).classList.contains('stub')`))
    await focus(first)
    await press(session, "j")
    assert.equal(await active(), draft, "opening the section still hydrates it and makes its card navigable")
    await press(session, "j")
    assert.equal(await active(), following)
    await value("document.querySelector('details.drafts > summary').click()")
    await press(session, "k")
    assert.equal(await active(), first)

    await press(session, "Enter")
    await waitFor(() => value("!document.getElementById('viewer').hidden"))
    await press(session, "ArrowDown")
    await waitFor(() => value(`V.card.id === ${JSON.stringify(following)}`))
    assert.match(await value("document.getElementById('vpos').textContent"), /shot 2 of 2$/)
    await press(session, "Escape")
    return session.report
  })
  assert.deepEqual([report.pageErrors, report.consoleErrors], [[], []])
})

test("a shared delayed cards response restores the latest keyboard destination", browserTest, async (t) => {
  const setup = await project(t, Array.from({ length: 40 }, (_, index) => ({ kind: "image", file: `image-${index}.png` })))
  const gallery = await startGallery({ workspace: setup.workspace })
  t.after(() => gallery.close())
  // Hold real /cards requests at an HTTP proxy, leaving gallery hydration and its promises intact.
  const gate = { blocked: true, held: [] }
  const proxy = createServer(async (incoming, response) => {
    const url = new URL(incoming.url, "http://localhost")
    if (url.pathname === "/cards" && gate.blocked) await new Promise((release) => gate.held.push({ ids: url.searchParams.get("ids").split(","), release }))
    if (response.destroyed) return
    const upstream = request({ host: "127.0.0.1", port: gallery.port, path: incoming.url, method: incoming.method,
      headers: { ...incoming.headers, host: `localhost:${gallery.port}` } }, (answer) => {
      response.writeHead(answer.statusCode, answer.headers)
      answer.pipe(response)
    })
    upstream.on("error", (error) => response.destroy(error))
    response.on("close", () => upstream.destroy())
    incoming.pipe(upstream)
  })
  await new Promise((resolve, reject) => { proxy.once("error", reject); proxy.listen(0, "127.0.0.1", resolve) })
  t.after(() => {
    gate.held.forEach((entry) => entry.release())
    proxy.closeAllConnections()
    return new Promise((resolve) => proxy.close(resolve))
  })
  const report = await openPage(`http://localhost:${proxy.address().port}/?t=${gallery.token}`, { browser, width: 1280, height: 800, deadline: Date.now() + 100000 }, async (session) => {
    const value = pageValue(session)
    await waitFor(() => value(`!document.body.classList.contains('busy') && document.querySelectorAll('main article.shot').length === ${setup.ids.length}`))
    await value("document.querySelector('main article.stub').scrollIntoView({block:'start'})")
    await waitFor(() => gate.held.some((entry) => entry.ids.length >= 2))
    const held = gate.held.find((entry) => entry.ids.length >= 2).ids
    const cards = await value("[...document.querySelectorAll('main article.shot')].map((card)=>card.id)")
    const index = cards.findIndex((id, at) => at > 0 && held.includes(id) && held.includes(cards[at + 1]))
    assert.ok(index > 0, "one genuine hydration batch covers adjacent cards")
    // While a request is slow, jump to the bottom and return with the keyboard.
    const end = `document.getElementById(${JSON.stringify(setup.ids[0])})`
    await value(end + ".scrollIntoView()")
    await waitFor(() => value(`queue.has(${end})`))
    assert.equal(gate.held.length, 1, "one pending automatic request while scrolling")
    const [first, last] = cards.slice(index, index + 2)
    await waitFor(() => value(`Boolean(loading.get(${JSON.stringify(first)})) && loading.get(${JSON.stringify(first)}) === loading.get(${JSON.stringify(last)})`))
    await value(`document.getElementById(${JSON.stringify(cards[index - 1])}).tabIndex=-1;document.getElementById(${JSON.stringify(cards[index - 1])}).focus()`)
    await press(session, "j")
    await press(session, "j")
    assert.equal(await value("document.activeElement.id"), last, "the last key selects the second pending card")
    await waitFor(() => value(`!queue.has(${end})`))
    gate.blocked = false
    gate.held.forEach((entry) => entry.release())
    await waitFor(() => value(`!document.getElementById(${JSON.stringify(first)}).classList.contains('stub') && !document.getElementById(${JSON.stringify(last)}).classList.contains('stub')`))
    assert.equal(await value("document.activeElement.id"), last, "the first callback cannot reclaim focus from the last keyboard destination")
    assert.equal(await value(end + ".classList.contains('stub')"), true, "the skipped card still waits")
    await value(end + ".scrollIntoView()")
    await waitFor(() => value(end + ".querySelector('.lead img')?.naturalWidth > 0"))
    return session.report
  })
  assert.deepEqual([report.pageErrors, report.consoleErrors], [[], []])
})

function pageValue(session) {
  return async (expression) => {
    const reply = await session.page("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true })
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
    return reply.result.value
  }
}

async function press(session, key) {
  const code = { Enter: 13, Escape: 27, ArrowDown: 40 }[key] ?? key.toUpperCase().charCodeAt(0)
  const text = key.length === 1 ? key : key === "Enter" ? "\r" : undefined
  await session.page("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key, text, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code })
  await session.page("Input.dispatchKeyEvent", { type: "keyUp", key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code })
}

async function waitFor(check) {
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.fail("Timed out waiting for the gallery")
}

test("file history spans the whole timeline and Back restores a date-filtered search", browserTest, async (t) => {
  const setup = await project(t, [
    { kind: "image", file: "art/lantern.png", madeAt: Date.parse("2026-02-01T12:00Z") },
    { kind: "image", file: "art/lantern.png", madeAt: Date.parse("2026-02-05T12:00Z") },
    { kind: "image", file: "art/star.png", madeAt: Date.parse("2026-02-05T12:00Z") },
  ])
  const gallery = await startGallery({ workspace: setup.workspace })
  t.after(() => gallery.close())
  const report = await openPage(gallery.url + "&q=lantern.png&from=2026-02-03", { browser, width: 1280, height: 800, deadline: Date.now() + 100000 }, async (session) => {
    const value = pageValue(session)
    const count = (n) => waitFor(() => value(`!document.body.classList.contains('busy') && document.querySelectorAll('main article.shot').length === ${n}`))
    await count(1)
    await value("document.querySelector('button[data-history]').click()")
    await count(2)
    assert.equal(await value("document.getElementById('from').value"), "")
    await value("history.back()")
    await count(1)
    assert.equal(await value("document.getElementById('from').value"), "2026-02-03")
    await value("document.getElementById('resetFilters').click()")
    await count(3)
    await value("const versions = document.getElementById('version'); versions.value = 'earlier'; versions.dispatchEvent(new Event('change'))")
    await count(1)
    assert.equal(await value("document.querySelector('main article.shot').id"), setup.ids[0])
    return session.report
  })
  assert.deepEqual([report.pageErrors, report.consoleErrors], [[], []])
})

test("the local theater approves a rough preview, compares takes in sync and releases the second player", { ...browserTest, skip: browserTest.skip || !installed }, async (t) => {
  const { ffmpeg } = await import("../src/plugins/ffmpeg/run.js")
  const { runStoryboard } = await import("../src/plugins/video/storyboard.js")
  const { workspace } = await project(t, [])
  const plan = { plan: "Orbit", number: 3, camera: "static" }
  const clip = path.join(workspace, "orbit.mp4")
  await ffmpeg(installed, ["-f", "lavfi", "-i", "testsrc2=size=192x108:rate=24:duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", clip])
  const run = (action, extra) => runStoryboard({ workspace, args: { action, ...plan, ...extra } })
  await run("plan", { story: "A turn", style: "flat", cast: [], shots: [{ ...plan, beat: "Pass", start: "Near", seconds: 2, must_see: ["Turn"],
    motion: { file: "orbit.mp4", beats: [{ at: 0, action: "Turn" }] } }] })
  const preview = await run("preview")
  const take = async (file) => {
    const saved = await saveFrames(workspace, [solidPNG(16, 9, [50, 60, 70])])
    await recordShot(workspace, saved.id, { source: "video", kind: "video", plan, file, clip: await saveClip(workspace, saved.id, clip), previs: { preview: preview.id } })
    return saved.id
  }
  const first = await take("one.mp4")
  const second = await take("two.mp4")
  const gallery = await startGallery({ workspace })
  t.after(() => gallery.close())
  const share = await gallery.share("127.0.0.1")
  const shared = new URL(share.url)
  shared.pathname = "/info"
  shared.searchParams.set("id", preview.id)
  assert.equal((await (await fetch(shared)).json()).approval, undefined)
  const report = await openPage(`${gallery.url}#theater/${preview.id}`, { browser, width: 1480, height: 910, deadline: Date.now() + 100000 }, async (session) => {
    const value = pageValue(session)
    await waitFor(() => value('!$("theater").hidden && !$("tapprove").hidden'))
    assert.equal(await value('$("tapprove").textContent'), "Approve motion")
    await value('$("tapprove").click()')
    await waitFor(() => value('$("tapprove").textContent === "Withdraw approval"'))
    assert.equal((await run("prepare")).preview.status, "approved")
    await value(`openTheater("${second}")`)
    await waitFor(() => value('!$("tcompare").hidden && tv.readyState >= 2'))
    assert.equal(await value('$("tapprove").hidden'), true)
    assert.deepEqual(await value('Array.from($("tcompare").options, item => item.value)'), ["", preview.id, first])
    await value(`$("tcompare").value = "${first}"; $("tcompare").dispatchEvent(new Event("change"))`)
    await waitFor(() => value('!$("tother").hidden && $("tother").readyState >= 2'))
    await value("tv.currentTime=1.25")
    await waitFor(() => value('Math.abs($("tother").currentTime - 1.25) < 0.05'))
    assert.equal(await value('$("tother").muted'), true)
    await value("tv.currentTime=0.1; tv.play()")
    await waitFor(() => value('!tv.paused && !$("tother").paused && tv.currentTime > 0.45'))
    await value("closeTheater()")
    assert.equal(await value('$("tother").hidden && !$("tother").hasAttribute("src")'), true)
    return session.report
  })
  assert.deepEqual([report.pageErrors, report.consoleErrors], [[], []])
})

test("the gallery toolbar covers the viewport edge while scrolling, even with cutout headers", browserTest, async (t) => {
  const setup = await project(t, [{ kind: "image", file: "unseen.png", prompt: "Sunset without text", question: "Report any lettering" }])
  const gallery = await startGallery({ workspace: setup.workspace })
  t.after(() => gallery.close())
  await openPage(gallery.url, { browser, width: 1100, height: 600, deadline: Date.now() + 100000 }, async (session) => {
    const value = pageValue(session)
    assert.equal(await value("document.querySelector('article.shot .ask').textContent"), "Sunset without text")
    assert.match(await value("document.querySelector('article.shot .more').textContent"), /Report any lettering/)
    // content-visibility can defer the card’s first layout past page load.
    await waitFor(() => value("document.querySelector('article.shot')?.innerText.length > 0"))
    assert.match(await value("document.querySelector('article.shot').innerText"), /No formal image check/)
    assert.doesNotMatch(await value("document.querySelector('article.shot').innerText"), /no problems reported/)
    await value(`document.documentElement.dataset.finish = 'battlements'
      document.body.style.height = '3000px'
      document.body.insertAdjacentHTML('beforeend','<div style="position:fixed;inset:0;z-index:1;background:#ff00ff"></div>')
      window.scrollTo(0, 317)`)
    await waitFor(() => value("window.scrollY > 0"))
    assert.equal(await value("document.querySelector('#top').getBoundingClientRect().top"), 0)
    const screenshot = await session.page("Page.captureScreenshot", { format: "png" })
    const { data } = decodePNG(Buffer.from(screenshot.data, "base64"))
    assert.notDeepEqual([...data.slice(22 * 4, 22 * 4 + 3)], [255, 0, 255])
    assert.equal(await value("getComputedStyle(document.querySelector('#top')).maskImage"), "none")
  })
})

test("file history keeps every request while the toolbar can hide older versions", browserTest, async (t) => {
  const setup = await project(t, [1, 2].map((version) => ({ kind: "image", file: "art/tower.png", prompt: "Tower " + version, sha256: "same" })))
  const gallery = await startGallery({ workspace: setup.workspace })
  t.after(() => gallery.close())
  await openPage(gallery.url, { browser, width: 1100, height: 690, deadline: Date.now() + 100000 }, async (session) => {
    const value = pageValue(session)
    await waitFor(() => value("document.querySelectorAll('article .output').length === 2"))
    // Offscreen cards skip layout. Scroll the repeated version into view
    // before asserting on rendered text.
    await value("Array.from(document.querySelectorAll('article.shot')).find(card => card.textContent.includes('Same file content'))?.scrollIntoView()")
    await waitFor(() => value("document.querySelector('main').innerText.includes('Same file content')"))
    await value("document.getElementById('collapseHistory').click()")
    await waitFor(() => value("document.querySelectorAll('article.shot').length === 1 && !document.body.classList.contains('busy')"))
    assert.equal(await value("document.querySelector('article .ask').textContent"), "Tower 2")
    assert.equal(await value("document.getElementById('collapseHistory').textContent"), "Show history")
    await value("document.querySelector('button[data-history]').click()")
    await waitFor(() => value("document.querySelectorAll('article.shot').length === 2 && !document.body.classList.contains('busy')"))
    assert.equal(await value("document.getElementById('collapseHistory').hidden"), true)
  })
})

test("live gallery follows a first capture and its review without interrupting a viewer or changing its filters", browserTest, async (t) => {
  const { workspace } = await project(t, [])
  const gallery = await startGallery({ workspace })
  t.after(() => gallery.close())
  const capture = async () => {
    const saved = await saveFrames(workspace, [solidPNG(40, 20, [190, 90, 80])])
    return path.basename(saved.files[0], ".png")
  }
  const report = await openPage(gallery.url, { browser, width: 1280, height: 800, deadline: Date.now() + 100000 }, async (session) => {
    const value = pageValue(session)
    await waitFor(() => value("stream?.readyState === 1 && !document.body.classList.contains('busy')"))
    const art = await capture()
    await waitFor(() => value(`document.getElementById("empty").hidden && Boolean(document.getElementById("${art}"))`))
    await recordShot(workspace, art, { source: "image", kind: "image", file: "skyline.png" })
    await waitFor(() => value('document.querySelector("main .output code")?.textContent === "skyline.png"'))
    const game = await capture()
    await recordShot(workspace, game, { source: "preview", role: "coder", title: "Game preview" })
    await waitFor(() => value('document.querySelectorAll("article.shot").length === 2 && document.querySelector("#who option[value=coder]") !== null'))
    assert.equal(await value('document.getElementById("views").value'), "all")
    await value(`document.querySelector("#${game} .lead a").click()`)
    await waitFor(() => value('!document.getElementById("viewer").hidden'))
    const next = await capture()
    await recordShot(workspace, next, { source: "review", role: "reviewer", title: "Reviewer check" })
    await waitFor(() => value('!document.getElementById("fresh").hidden'))
    assert.equal(await value('V.card.id'), game)
    assert.equal(await value('document.querySelectorAll("article.shot").length'), 2)
    await press(session, "Escape")
    await value('document.getElementById("fresh").click()')
    await waitFor(() => value('document.querySelectorAll("article.shot").length === 3 && document.getElementById("fresh").hidden'))
    assert.equal(await value("location.hash"), "", "refresh releases the picture link and resumes following")
    await value('document.getElementById("views").value = "made"; document.getElementById("views").dispatchEvent(new Event("change"))')
    await waitFor(() => value('document.querySelectorAll("article.shot").length === 1 && location.search.includes("show=made")'))
    const later = await capture()
    await recordShot(workspace, later, { source: "preview", title: "Next revision" })
    await waitFor(() => value('document.getElementById("count").textContent === "1 of 4 shots"'))
    assert.equal(await value('document.querySelector("article.shot").id'), art)
    assert.equal(await value('document.getElementById("views").value'), "made")
    return session.report
  })
  assert.deepEqual([report.pageErrors, report.consoleErrors], [[], []])
})

test("a pending playthrough promotes the latest frame and keeps earlier frames individually addressable", async (t) => {
  const { workspace } = await project(t, [])
  const saved = await saveFrames(workspace, [solidPNG(18, 12, [80, 90, 110]), solidPNG(18, 12, [120, 50, 30])])
  const data = await galleryData(workspace)
  const model = galleryModel(data)
  const look = await webLook()
  const query = parseQuery(new URLSearchParams())
  data.shots[0].pending = true
  const html = galleryPage({ data, model, page: listPage(model, query), query, full: new Set([saved.id]), token: "test", workspace,
    look, motions: new Map(), tag: "r1", zone: "UTC" })
  assert.match(html, /In progress · unverified/)
  assert.match(html, /class="lead"><a [^>]*data-i="1"/)
  assert.match(html, /class="strip"><a [^>]*data-i="0"/)
})
