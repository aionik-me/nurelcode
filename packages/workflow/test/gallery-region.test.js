import { test } from "node:test"
import assert from "node:assert/strict"
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import vm from "node:vm"
import { regionGeometry, REGION_SCRIPT } from "../src/gallery-region.js"
import { regionAction } from "../src/gallery-region-actions.js"
import { startGallery } from "../src/gallery-server.js"
import { decodePNG } from "../src/png.js"
import { recordShot, saveClip, saveFrames } from "../src/screenshots.js"
import { openPage } from "../src/app-view.js"
import { testBrowser } from "./fixtures/browser.js"
import { solidPNG } from "./fixtures/solid-png.js"
import { removeLast } from "./fixtures/remove-last.js"

async function project(t, { width = 8, height = 6, kind = "image", fields, png = solidPNG(width, height, (x, y) => [x % 256, y % 256, 80]) } = {}) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-region-")))
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const frames = await saveFrames(workspace, [png])
  const frame = path.basename(frames.files[0])
  const id = path.basename(frame, ".png")
  const clip = kind === "video" ? await saveClip(workspace, id, fileURLToPath(new URL("./fixtures/clip-vp9.mp4", import.meta.url))) : undefined
  await recordShot(workspace, id, { kind, agent: "nurel", session: "test-session", file: kind === "video" ? "take.mp4" : "picture.png", ...(clip ? { clip, seconds: "4", fps: 12 } : {}), ...fields })
  return { workspace, png, id, frame, body: { kind: "region", id, frame, box: { x: 1, y: 2, width: 3, height: 4 } } }
}

test("selection geometry maps resized and letterboxed images to original pixels and bounds reverse drags", () => {
  const geometry = regionGeometry()
  assert.deepEqual(geometry.point(60, 45, { left: 10, top: 20, width: 100, height: 50 }, 400, 200), { x: 200, y: 100 })
  assert.deepEqual(geometry.point(210, 220, { left: 10, top: 20, width: 400, height: 400 }, 400, 200), { x: 200, y: 100 })
  assert.equal(geometry.point(20, 30, { left: 10, top: 20, width: 400, height: 400 }, 400, 200), undefined, "letterbox is not image")
  assert.deepEqual(geometry.point(-100, 999, { left: 10, top: 20, width: 400, height: 400 }, 400, 200, true), { x: 0, y: 200 })
  assert.deepEqual(geometry.box({ x: 7.6, y: 5.2 }, { x: 1.2, y: -5 }, 8, 6), { x: 1, y: 0, width: 7, height: 6 })
  for (const box of [{ x: -1, y: 0, width: 2, height: 2 }, { x: 0, y: 0, width: 0, height: 1 }, { x: 7, y: 5, width: 2, height: 1 }, { x: .5, y: 0, width: 1, height: 1 }])
    assert.equal(geometry.valid(box, 8, 6), false)
  assert.doesNotThrow(() => new vm.Script(REGION_SCRIPT), "the emitted script parses")
})

test("saved boxes keep exact source bytes and pixel coordinates in private, independent files", async (t) => {
  const setup = await project(t)
  const saved = await regionAction({ workspace: setup.workspace, body: { ...setup.body, text: "change the sail", output: "assets/sail.png" } })
  assert.deepEqual(saved.call, { prompt: "change the sail", edit: saved.call.edit, region: setup.body.box, output: "assets/sail.png" })
  assert.match(saved.file, /^\.nurel\/regions\/selection-[A-Za-z0-9]+\/selection\.json$/)
  assert.deepEqual(await readFile(path.join(setup.workspace, saved.call.edit)), setup.png)
  const record = JSON.parse(await readFile(path.join(setup.workspace, saved.file), "utf8"))
  assert.deepEqual([record.width, record.height, record.mode, record.call], [8, 6, "box", saved.call])
  assert.equal((await stat(path.join(setup.workspace, saved.file))).mode & 0o777, 0o600)
  const again = await regionAction({ workspace: setup.workspace, body: setup.body })
  assert.notEqual(saved.file, again.file, "a new selection never overwrites one an agent may still use")
  await rm(path.join(setup.workspace, ".nurel", "screenshots"), { recursive: true, force: true })
  assert.deepEqual(await readFile(path.join(setup.workspace, saved.call.edit)), setup.png, "gallery pruning cannot change the selected source")
})

test("painted masks retain source dimensions, gray edge values and white-edit polarity in an 8-bit grayscale PNG", async (t) => {
  const setup = await project(t)
  const png = solidPNG(8, 6, (x, y) => { const v = y === 2 ? x * 32 : 0; return [v, v, v] })
  const saved = await regionAction({ workspace: setup.workspace, body: { ...setup.body, box: undefined, mask: png.toString("base64") } })
  const bytes = await readFile(path.join(setup.workspace, saved.selection.mask))
  assert.deepEqual([bytes[24], bytes[25]], [8, 0], "stored as gray, not an RGB picture that only looks gray")
  assert.deepEqual(decodePNG(bytes), decodePNG(png))
  const record = JSON.parse(await readFile(path.join(setup.workspace, saved.file)))
  assert.equal(record.selection.polarity, "white edits; black preserves")
  assert.equal(saved.exportOnly, true)
  assert.equal(saved.call, undefined, "a mask never pretends to be a supported workflow_image call")
  await assert.rejects(regionAction({ workspace: setup.workspace, body: { ...setup.body, box: undefined, mask: png.toString("base64"), tell: true, text: "change it" }, deliver: () => assert.fail("No mask inference") }), /local exports/)
})

test("box saves and agent messages warn about incompatible masked-edit sources without changing their pixels", async (t) => {
  for (const options of [{ width: 8, height: 6 }, { width: 1280, height: 720, png: solidPNG(1280, 720, (x, y) => [80, 90, 100, x === 1279 && y === 719 ? 254 : 255]) }]) {
    const setup = await project(t, options)
    const received = []
    const saved = await regionAction({ workspace: setup.workspace, body: { ...setup.body, tell: true, text: "repair the sail" }, deliver: (message) => { received.push(message); return { queued: true } } })
    assert.match(saved.warning, /Masked edit currently needs a 1280 × 720 opaque PNG/)
    assert.match(saved.warning, options.width === 8 ? /8 × 6/ : /transparency/)
    assert.ok(saved.message.includes(saved.warning), "the gallery status displays the warning even when delivery was queued")
    assert.ok(received[0].text.includes(saved.warning), "the agent receives the same warning")
    assert.match(received[0].text, /Do not run these inputs unchanged/)
    assert.deepEqual(await readFile(path.join(setup.workspace, saved.call.edit)), setup.png, "no implicit resize or flatten")
    assert.equal(JSON.parse(await readFile(path.join(setup.workspace, saved.file))).warning, saved.warning)
    const local = await regionAction({ workspace: setup.workspace, body: setup.body })
    assert.ok(local.message.includes(local.warning), "saving without delivery also warns")
  }
  for (const color of [[80, 90, 100], [80, 90, 100, 255]]) {
    const setup = await project(t, { width: 1280, height: 720, png: solidPNG(1280, 720, color) })
    const saved = await regionAction({ workspace: setup.workspace, body: setup.body })
    assert.equal(saved.warning, undefined, "an opaque PNG at the supported size needs no warning, including RGBA")
  }
})

test("bad selections, wrong source frames, empty or colored masks cannot create artifacts", async (t) => {
  const setup = await project(t)
  const invoke = (body) => regionAction({ workspace: setup.workspace, body: { ...setup.body, ...body } })
  for (const body of [{ frame: "../../outside.png" }, { id: "missing" }, { box: { x: 7, y: 0, width: 2, height: 1 } },
    { box: { x: 0, y: 0, width: 1.5, height: 1 } }, { mask: setup.png.toString("base64") },
    { box: undefined, mask: solidPNG(8, 6, [255, 0, 0]).toString("base64") }, { box: undefined, mask: solidPNG(8, 6, [0, 0, 0]).toString("base64") },
    { box: undefined, mask: solidPNG(4, 3, [255, 255, 255]).toString("base64") }, { box: undefined, mask: "not a png" }, { tell: true, text: " " }])
    await assert.rejects(invoke(body))
  assert.equal((await readdir(path.join(setup.workspace, ".nurel"))).includes("regions"), false, "no selections directory was created")
})

test("captured video frames are explicit PNG snapshots with a time; photos cannot upload replacement sources", async (t) => {
  const setup = await project(t, { kind: "video" })
  const saved = await regionAction({ workspace: setup.workspace, body: { ...setup.body, png: setup.png.toString("base64"), at: 1.25 } })
  const record = JSON.parse(await readFile(path.join(setup.workspace, saved.file)))
  assert.deepEqual([record.at, record.frame], [1.25, null])
  for (const at of [undefined, -1, "1"])
    await assert.rejects(regionAction({ workspace: setup.workspace, body: { ...setup.body, png: setup.png.toString("base64"), at } }), /names its time/)
  const photo = await project(t)
  await assert.rejects(regionAction({ workspace: photo.workspace, body: { ...photo.body, png: photo.png.toString("base64"), at: 0 } }), /belongs to a video/)
})

test("selection directories refuse a symlink out of the project", async (t) => {
  const setup = await project(t)
  const outside = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-region-outside-")))
  removeLast(t, outside)
  await symlink(outside, path.join(setup.workspace, ".nurel", "regions"))
  await assert.rejects(regionAction({ workspace: setup.workspace, body: setup.body }), /stay inside the project/)
  assert.deepEqual(await readdir(outside), [])
})

test("agent delivery is explicit, truthful when queued or unavailable, and keeps saved inputs on delivery failure", async (t) => {
  const setup = await project(t)
  const received = []
  const deliver = (message) => { received.push(message); return { queued: true } }
  await regionAction({ workspace: setup.workspace, body: setup.body, deliver })
  assert.equal(received.length, 0, "saving alone does not call an agent")
  const saved = await regionAction({ workspace: setup.workspace, body: { ...setup.body, tell: true, text: "repair the sail" }, deliver })
  assert.equal(saved.queued, true)
  assert.equal(received[0].shot.id, setup.id)
  assert.match(received[0].text, /workflow_image/)
  assert.ok(received[0].text.includes(JSON.stringify(saved.call)))
  const failed = await regionAction({ workspace: setup.workspace, body: { ...setup.body, tell: true, text: "repair" }, deliver: () => { throw new Error("session ended") } })
  assert.match(failed.message, /Could not send.*session ended/)
  assert.deepEqual(await readFile(path.join(setup.workspace, failed.call.edit)), setup.png)
  const absent = await regionAction({ workspace: setup.workspace, body: { ...setup.body, tell: true, text: "repair" } })
  assert.match(absent.message, /open the gallery from a NurelCode screen/)
})

test("filesystem failures in region saving and delivery do not expose absolute paths", async (t) => {
  const setup = await project(t)
  const saved = await regionAction({ workspace: setup.workspace, body: { ...setup.body, tell: true, text: "repair" },
    deliver: () => readFile(path.join(setup.workspace, "private-agent-file")) })
  assert.match(saved.message, /Could not send.*source still exists/)
  assert.equal(saved.message.includes(setup.workspace), false)
  await rm(path.join(setup.workspace, ".nurel", "regions"), { recursive: true })
  await writeFile(path.join(setup.workspace, ".nurel", "regions"), "not a directory")
  await assert.rejects(regionAction({ workspace: setup.workspace, body: setup.body }), (error) => {
    assert.match(error.message, /project folder is writable/)
    assert.equal(error.message.includes(setup.workspace), false)
    return true
  })
})

test("later concurrent saves expire old boxes and masks, while recent and queued source snapshots survive", async (t) => {
  const setup = await project(t)
  const box = await regionAction({ workspace: setup.workspace, body: setup.body })
  const mask = await regionAction({ workspace: setup.workspace, body: { ...setup.body, box: undefined, mask: solidPNG(8, 6, [255, 255, 255]).toString("base64") } })
  const recent = await regionAction({ workspace: setup.workspace, body: { ...setup.body, tell: true, text: "repair" }, deliver: () => ({ queued: true }) })
  for (const [saved, days] of [[box, 31], [mask, 31], [recent, 29]]) {
    const file = path.join(setup.workspace, saved.file)
    const manifest = JSON.parse(await readFile(file, "utf8"))
    await writeFile(file, JSON.stringify({ ...manifest, created: Date.now() - days * 86400000 }))
  }
  await assert.rejects(regionAction({ workspace: setup.workspace, body: { ...setup.body, box: { x: -1, y: 0, width: 1, height: 1 } } }))
  assert.deepEqual(await readFile(path.join(setup.workspace, box.call.edit)), setup.png, "refused actions do not prune")
  const saved = await Promise.all(Array.from({ length: 4 }, () => regionAction({ workspace: setup.workspace, body: setup.body })))
  for (const file of [box.file, mask.file]) await assert.rejects(stat(path.join(setup.workspace, path.dirname(file))), { code: "ENOENT" })
  for (const item of [recent, ...saved]) assert.deepEqual(await readFile(path.join(setup.workspace, item.call.edit)), setup.png)
  assert.equal(new Set(saved.map((item) => item.file)).size, 4)
})

test("selection retention skips links, added user files and incomplete or malformed manifests without failing a save", async (t) => {
  const setup = await project(t)
  const saved = []
  for (let i = 0; i < 5; i++) saved.push(await regionAction({ workspace: setup.workspace, body: setup.body }))
  for (const item of saved) {
    const file = path.join(setup.workspace, item.file)
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file)), created: Date.now() - 31 * 86400000 }))
  }
  const outside = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-region-kept-")))
  removeLast(t, outside)
  const canary = path.join(outside, "canary")
  await writeFile(canary, "keep this")
  const parent = path.join(setup.workspace, ".nurel", "regions")
  await symlink(outside, path.join(parent, "selection-LINKED"))
  await mkdir(path.join(parent, "my-selections"))
  await writeFile(path.join(setup.workspace, saved[0].file), "{")
  await writeFile(path.join(setup.workspace, path.dirname(saved[1].file), "notes.txt"), "user notes")
  await rm(path.join(setup.workspace, saved[2].call.edit))
  await symlink(canary, path.join(setup.workspace, saved[2].call.edit))
  await rm(path.join(setup.workspace, saved[3].call.edit))
  await rm(path.join(setup.workspace, saved[4].file))
  await symlink(canary, path.join(setup.workspace, saved[4].file))
  const next = await regionAction({ workspace: setup.workspace, body: setup.body })
  assert.deepEqual(await readFile(path.join(setup.workspace, next.call.edit)), setup.png)
  for (const item of saved) assert.equal((await stat(path.join(setup.workspace, path.dirname(item.file)))).isDirectory(), true)
  assert.equal((await lstat(path.join(parent, "selection-LINKED"))).isSymbolicLink(), true)
  assert.equal((await stat(path.join(parent, "my-selections"))).isDirectory(), true)
  assert.equal(await readFile(canary, "utf8"), "keep this")
})

test("agent delivery runs outside the region save lock", async (t) => {
  const setup = await project(t)
  const saved = await regionAction({ workspace: setup.workspace, body: { ...setup.body, tell: true, text: "repair" },
    deliver: async () => { await regionAction({ workspace: setup.workspace, body: setup.body }); return { queued: true } } })
  assert.equal(saved.queued, true, "a delivery that saves another selection is not locked out")
})

test("region saving uses the gallery's existing token, Host and same-origin JSON action boundary", async (t) => {
  const setup = await project(t)
  const gallery = await startGallery({ workspace: setup.workspace })
  t.after(() => gallery.close())
  const url = `http://localhost:${gallery.port}`
  const post = (token = gallery.token, headers = {}) => fetch(`${url}/action?t=${token}`, { method: "POST", headers: { origin: url, "content-type": "application/json", ...headers }, body: JSON.stringify(setup.body) })
  assert.equal((await post("wrong")).status, 403)
  assert.equal((await post(gallery.token, { origin: "http://other.example" })).status, 403)
  assert.equal((await post(gallery.token, { "content-type": "text/plain" })).status, 415)
  const response = await post()
  assert.equal(response.status, 200)
  const saved = await response.json()
  assert.equal(saved.ok, true)
  assert.deepEqual(saved.call.region, setup.body.box)
})

const browser = await testBrowser()

test("the real gallery editor draws source-pixel boxes at zoom, paints and undoes masks, and sends only on request", { skip: !browser && "no Linux Chromium on this machine", timeout: 120000 }, async (t) => {
  const setup = await project(t, { width: 320, height: 240 })
  const delivered = []
  const gallery = await startGallery({ workspace: setup.workspace, links: { onAction: (message) => { delivered.push(message); return { queued: true } } } })
  t.after(() => gallery.close())
  const saved = []
  const report = await openPage(gallery.url, { browser, width: 1280, height: 800, deadline: Date.now() + 100000 }, async (session) => {
    const value = async (expression) => {
      const reply = await session.page("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true })
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
      return reply.result.value
    }
    const until = async (expression) => {
      const deadline = Date.now() + 12000
      while (Date.now() < deadline) { if (await value(expression)) return; await new Promise((resolve) => setTimeout(resolve, 30)) }
      assert.fail(`Timed out: ${expression}`)
    }
    const click = (id) => value(`document.getElementById(${JSON.stringify(id)}).click()`)
    const drag = async (from, to) => {
      const rect = await value('(() => {const r=document.getElementById("region-canvas").getBoundingClientRect();return {left:r.left,top:r.top,width:r.width,height:r.height}})()')
      const point = ([x, y]) => ({ x: rect.left + x * rect.width / 320, y: rect.top + y * rect.height / 240 })
      await session.page("Input.dispatchMouseEvent", { type: "mousePressed", ...point(from), button: "left", buttons: 1, clickCount: 1 })
      await session.page("Input.dispatchMouseEvent", { type: "mouseMoved", ...point(to), button: "left", buttons: 1 })
      await session.page("Input.dispatchMouseEvent", { type: "mouseReleased", ...point(to), button: "left", buttons: 0, clickCount: 1 })
    }
    await value(`document.getElementById(${JSON.stringify(setup.id)}).querySelector('a.f').click()`)
    await click("vregion")
    await until('document.getElementById("region-size").textContent === "320 × 240 px"')
    await value('document.dispatchEvent(new KeyboardEvent("keydown", {key:"a",bubbles:true}))')
    await value('document.getElementById("region-zoom").value="2";document.getElementById("region-zoom").dispatchEvent(new Event("input"))')
    await drag([120, 100], [20, 10])
    assert.deepEqual(await value('["x","y","width","height"].map(k=>Number(document.getElementById("region-"+k).value))'), [20, 10, 100, 90])
    await click("region-save")
    await until('!document.getElementById("region-result").hidden')
    saved.push(await value('JSON.parse(document.getElementById("region-request").value)'))
    assert.equal(delivered.length, 0)
    await value('document.getElementById("region-prompt").value="Change the selected box"')
    await click("region-send")
    await until('document.getElementById("region-status").textContent.includes("queued")')
    await value('document.getElementById("region-width").value="9999";document.getElementById("region-width").dispatchEvent(new Event("change"))')
    assert.equal(await value('document.getElementById("region-save").disabled'), true, "an invalid numeric box cannot save the old valid selection")
    await click("region-mask")
    assert.equal(await value('getComputedStyle(document.getElementById("region-coordinates")).display'), "none")
    await drag([40, 40], [70, 40])
    await click("region-undo")
    await until('document.getElementById("region-save").disabled')
    await drag([40, 40], [70, 40])
    await value('document.getElementById("region-brush").value="128";document.getElementById("region-erase").checked=true')
    await drag([0, 40], [140, 40])
    await until('document.getElementById("region-save").disabled')
    await click("region-undo")
    await until('!document.getElementById("region-save").disabled')
    await value('document.getElementById("region-brush").value="32";document.getElementById("region-erase").checked=false')
    await value('document.getElementById("region-prompt").value="Change the painted area"')
    assert.equal(await value('document.getElementById("region-send").disabled'), true, "masks are exports until the gateway publishes its mask contract")
    await click("region-save")
    await until('document.getElementById("region-status").textContent.includes("Mask exported locally")')
    saved.push(await value('JSON.parse(document.getElementById("region-request").value)'))
    const rect = await value('(() => {const r=document.getElementById("region-canvas").getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()')
    await value('document.getElementById("region-canvas").addEventListener("pointerdown", event=>event.currentTarget.dataset.pointer=event.pointerId, {once:true})')
    await session.page("Input.dispatchMouseEvent", { type: "mousePressed", ...rect, button: "left", buttons: 1, clickCount: 1 })
    await value(`(() => {const canvas=document.getElementById("region-canvas");for(let i=0;i<5001;i++)canvas.dispatchEvent(new PointerEvent("pointermove", {pointerId:Number(canvas.dataset.pointer),clientX:${rect.x},clientY:${rect.y},buttons:1}))})()`)
    assert.match(await value('document.getElementById("region-status").textContent'), /This stroke is full/)
    await session.page("Input.dispatchMouseEvent", { type: "mouseReleased", ...rect, button: "left", buttons: 0, clickCount: 1 })
    await session.page("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" })
    assert.deepEqual(await value('[document.getElementById("region-editor").hidden,document.getElementById("viewer").hidden]'), [true, false], "Escape closes only the region editor")
    await click("vregion")
    await click("region-close")
    await until('document.getElementById("region-editor").hidden')
    return session.report
  })
  assert.equal(delivered.length, 1)
  assert.deepEqual(saved[0].region, { x: 20, y: 10, width: 100, height: 90 })
  const mask = decodePNG(await readFile(path.join(setup.workspace, saved[1].mask)))
  assert.deepEqual([mask.width, mask.height], [320, 240])
  assert.equal(mask.data[(40 * 320 + 50) * 4], 255)
  assert.equal(mask.data[0], 0)
  assert.deepEqual([report.pageErrors, report.consoleErrors], [[], []])
})

test("a paused theater frame opens as an exact local snapshot without relaxing the gallery's image CSP", { skip: !browser && "no Linux Chromium on this machine", timeout: 120000 }, async (t) => {
  const setup = await project(t, { kind: "video" })
  const gallery = await startGallery({ workspace: setup.workspace })
  t.after(() => gallery.close())
  const response = await fetch(gallery.url)
  assert.match(response.headers.get("content-security-policy"), /img-src 'self';/)
  const report = await openPage(gallery.url, { browser, width: 1280, height: 800, deadline: Date.now() + 100000 }, async (session) => {
    const value = async (expression) => {
      const reply = await session.page("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true })
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
      return reply.result.value
    }
    const until = async (expression) => {
      const deadline = Date.now() + 12000
      while (Date.now() < deadline) { if (await value(expression)) return; await new Promise((resolve) => setTimeout(resolve, 30)) }
      assert.fail(`Timed out: ${expression}`)
    }
    await value(`document.querySelector('[data-theater="${setup.id}"]').click()`)
    await until('document.getElementById("tvideo").readyState >= 2 && !document.getElementById("tvideo").seeking')
    const jump = (text) => value(`document.getElementById("twhere").value = ${JSON.stringify(text)}; document.getElementById("tjump").requestSubmit()`)
    await jump("#0")
    assert.match(await value('document.getElementById("tmsg").textContent'), /inside this clip/)
    await jump("#1")
    await until('!document.getElementById("tvideo").seeking && document.getElementById("tvideo").currentTime > 0')
    assert.match(await value('document.getElementById("ttime").textContent'), /frame 1\b/)
    await jump("0:00")
    await until('!document.getElementById("tvideo").seeking && document.getElementById("tvideo").currentTime === 0')
    for (const dimension of ["videoWidth", "videoHeight"]) {
      await value(`Object.defineProperty(document.getElementById("tvideo"), ${JSON.stringify(dimension)}, {value:0,configurable:true})`)
      await value('document.getElementById("tregion").click()')
      assert.match(await value('document.getElementById("tmsg").textContent'), /frame to finish loading/)
      assert.equal(await value('document.getElementById("region-editor").hidden'), true)
      await value(`delete document.getElementById("tvideo")[${JSON.stringify(dimension)}]`)
    }
    await value('document.getElementById("tregion").click()')
    await until('document.getElementById("region-canvas").width > 1 && !document.getElementById("region-editor").hidden && document.getElementById("region-canvas").getContext("2d").getImageData(0,0,1,1).data[3] === 255')
    assert.equal(await value('document.getElementById("tvideo").paused'), true)
    const before = await value('(() => { const v=document.getElementById("tvideo"),c=document.getElementById("region-canvas");return {at:v.currentTime,width:c.width,height:c.height,pixels:Array.from(c.getContext("2d").getImageData(0,0,c.width,c.height).data)}})()')
    await value('["x","y","width","height"].forEach((key,i)=>{const input=document.getElementById("region-"+key);input.value=[0,0,1,1][i];input.dispatchEvent(new Event("change"))})')
    await until('!document.getElementById("region-save").disabled')
    await value('document.getElementById("region-save").click()')
    await until('!document.getElementById("region-result").hidden')
    const call = await value('JSON.parse(document.getElementById("region-request").value)')
    const source = decodePNG(await readFile(path.join(setup.workspace, call.edit)))
    assert.deepEqual([source.width, source.height], [before.width, before.height])
    assert.deepEqual(Array.from(source.data), before.pixels, "selection overlays never appear in the source snapshot")
    const manifest = JSON.parse(await readFile(path.join(setup.workspace, path.dirname(call.edit), "selection.json")))
    assert.equal(manifest.at, before.at)
    await value('document.getElementById("region-close").click()')
    assert.equal(await value('document.getElementById("theater").hidden'), false)
    return session.report
  })
  assert.deepEqual([report.pageErrors, report.consoleErrors], [[], []])
})

test("a Studio first-frame selection keeps its take and uses pixel edges for tracking", async (t) => {
  const setup = await project(t, { kind: "video", fields: { plan: { plan: "Flight", number: 3 }, studioStage: "produce", fps: 24 } })
  const body = { ...setup.body, png: setup.png.toString("base64"), at: 0, tell: true, text: "Paint the wings orange" }
  const messages = []
  const deliver = async ({ text }) => messages.push(text)
  const first = await regionAction({ workspace: setup.workspace, body, deliver })
  assert.deepEqual(first.studio, { plan: "Flight", number: 3, take: setup.id, box: [1, 2, 4, 6] })
  assert.match(messages[0], /run through track/)
  assert.doesNotMatch(messages[0], /workflow_image/)
  const later = await regionAction({ workspace: setup.workspace, body: { ...body, at: 1 }, deliver })
  assert.equal(later.studio, undefined)
  assert.match(messages[1], /workflow_image/)
})
