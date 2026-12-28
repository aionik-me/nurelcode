import { test } from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtemp, realpath, symlink, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { openPage } from "../src/app-view.js"
import { serverAuthorization } from "../src/engine/index.js"
import { mobileServer } from "../src/mobile/server.js"
import { recordShot, saveFrames, startShot } from "../src/screenshots.js"
import { testBrowser } from "./fixtures/browser.js"
import { removeLast } from "./fixtures/remove-last.js"
import { solidPNG } from "./fixtures/solid-png.js"

async function project(t, phone, changed) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nc-web-")))
  removeLast(t, workspace)
  const shot = await saveFrames(workspace, [solidPNG(160, 90, [43, 164, 120])])
  const clip = shot.id + ".mp4"
  await writeFile(path.join(shot.folder, clip), "video bytes")
  await recordShot(workspace, shot.id, { kind: "video", title: "Sunrise", clip })
  const root = { id: "ses_main", title: "Harbor", directory: workspace, time: { updated: Date.now() } }
  const sessions = [root, { ...root, id: "ses_other", directory: "/" }, { ...root, id: "ses_child", parentID: root.id },
    { ...root, id: "ses_old", time: { archived: 42 } }]
  const sent = []
  const feed = { states: {}, rows: undefined, asks: [] }
  const password = "test-credential"
  const runtime = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost")
    assert.equal(req.headers.authorization, serverAuthorization(password))
    assert.equal(url.searchParams.get("directory"), workspace)
    res.setHeader("Content-Type", "application/json")
    if (url.pathname === "/event" && feed.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.flushHeaders()
      feed.stream(res)
      return
    }
    if (url.pathname === "/session") return res.end(JSON.stringify(req.method === "GET" ? sessions : root))
    if (url.pathname === "/session/status") return res.end(JSON.stringify(feed.states))
    if (url.pathname === "/permission") return res.end(JSON.stringify(feed.asks))
    if (url.pathname === "/session/ses_remote/message") return res.end("[]")
    if (url.pathname === "/session/ses_main/message" && feed.rows) return res.end(JSON.stringify(feed.rows))
    if (url.pathname === "/session/ses_main/message") return res.end(JSON.stringify([{ info: { role: "assistant", sessionID: root.id, time: { created: Date.now() } },
      parts: [{ type: "reasoning", text: "private" }, { type: "text", text: "Ready <b>Hello</b>" }, { type: "text", synthetic: true, text: "secret" }] }]))
    if (url.pathname === "/session/ses_main/prompt_async") {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      sent.push(JSON.parse(Buffer.concat(chunks)))
      if (feed.hold) return feed.hold(res)
      if (sent.at(-1).parts[0].text === "uncertain") return res.destroy()
      return res.writeHead(204).end()
    }
    return res.end(JSON.stringify(sessions.find((item) => url.pathname === "/session/" + item.id) ?? null))
  }).listen(0, "127.0.0.1")
  await once(runtime, "listening")
  t.after(() => runtime.close())
  const record = { workspace, url: "http://127.0.0.1:" + runtime.address().port, password }
  const bridge = await mobileServer({ record, phone, changed })
  t.after(() => bridge.stop())
  return { ...bridge, feed, sessions, sent, shot, record, clip, root }
}

test("browser pairing is single use, same origin and scoped to a project, its root chats and capture files", async (t) => {
  const app = await project(t)
  const origin = new URL(app.url).origin
  const get = (route, headers) => fetch(app.url + route, { headers })
  const post = (route, body, headers) => fetch(app.url + route, { method: "POST", headers: { origin, "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) })
  const key = { code: app.code }
  assert.equal((await get("mission")).status, 401)
  assert.equal((await get("events?id=ses_main")).status, 401)
  assert.equal((await get("events?view=gallery")).status, 401)
  assert.equal((await get("clip/" + app.clip)).status, 401)
  assert.equal((await post("pair", key, { origin: "https://example.org" })).status, 403)
  assert.equal((await post("pair", { code: "bad" })).status, 401)
  const paired = await post("pair", key)
  assert.equal(paired.status, 200)
  assert.match(paired.headers.get("set-cookie"), /HttpOnly; SameSite=Strict/)
  const headers = { cookie: paired.headers.get("set-cookie").split(";")[0] }
  assert.equal((await get("events?view=gallery&id=ses_other", headers)).status, 409)
  assert.equal((await post("pair", key)).status, 401)
  const snapshot = await (await get("mission", headers)).json()
  assert.deepEqual(snapshot.sessions.map((item) => item.id), ["ses_main"])
  assert.ok(!JSON.stringify(snapshot).includes(app.record.password))
  for (const id of ["ses_child", "ses_other", "ses_old", "../../", "ses_missing"]) {
    assert.equal((await post("send", { id, text: "go" }, headers)).status, 409)
    assert.equal((await get("chat?id=" + id, headers)).status, 409)
    assert.equal((await get("events?id=" + id, headers)).status, 409)
  }
  assert.equal((await get("session", headers)).status, 404)
  const chat = await (await get("chat", headers)).json()
  assert.deepEqual(chat.messages.map((item) => item.text), ["Ready <b>Hello</b>"])
  assert.equal((await post("send", { id: "ses_main", text: "go", agent: "other" }, headers)).status, 200)
  assert.equal(app.sent.length, 1)
  assert.equal(app.sent[0].agent, "nurel")
  const gallery = await (await get("gallery", headers)).json()
  assert.equal(gallery.shots[0].clip, app.clip)
  const range = await get("clip/" + app.clip, { ...headers, range: "bytes=2-4" })
  assert.equal(range.status, 206)
  assert.equal(range.headers.get("cache-control"), "no-store")
  assert.equal(await range.text(), "deo")
  const link = "view-123-abcdef01.png"
  await symlink(path.join(app.shot.folder, app.shot.id + ".json"), path.join(app.shot.folder, link))
  assert.equal((await get("frame/" + link, headers)).status, 404)
  assert.equal((await post("logout", {}, headers)).status, 200)
  assert.equal((await get("mission", headers)).status, 401)
  await assert.rejects(mobileServer({ record: app.record, origin: "http://example.org" }), /HTTPS/)
})

const browser = await testBrowser()
test("phone browser pairs, navigates sessions and gallery, survives a lost acknowledgement without replay and locks", { skip: !browser, timeout: 60000 }, async (t) => {
  const app = await project(t)
  await openPage(app.url, { browser, width: 390, height: 844, deadline: Date.now() + 55000 }, async (session) => {
    const value = async (expression) => {
      const reply = await session.page("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true })
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
      return reply.result.value
    }
    const wait = async (expression) => {
      const end = Date.now() + 7000
      while (!await value(expression)) {
        if (Date.now() > end) assert.fail(expression + " " + await value("document.body.innerText"))
        await sleep(40)
      }
    }
    await wait("!document.querySelector('#pair').hidden")
    await value(`document.querySelector('#code').value="${app.code}"; document.querySelector('#pair').requestSubmit()`)
    await wait("document.querySelector('#messages').innerText.includes('Ready <b>Hello</b>')")
    assert.equal(await value("document.querySelector('#project').offsetWidth > 0"), true)
    app.sessions.push({ ...app.root, id: "ses_active", title: "Other job" })
    app.feed.states.ses_active = { type: "busy" }
    await value("document.querySelector('[data-tab=mission]').click()")
    await wait("document.querySelector('#board').innerText.includes('Harbor')")
    await wait("document.querySelector('.jump')?.innerText.includes('Working · Other job')")
    assert.equal(await value("document.querySelector('#sessions').value"), "ses_main")
    assert.equal(await value("document.querySelector('#sessions').options[0].value"), "ses_active")
    await value("document.querySelector('#browse').click()")
    assert.equal(await value("document.activeElement.id === 'find' && document.querySelector('#library').clientHeight > 0"), true)
    await value("document.querySelector('#recent .chosen').click()")
    assert.equal(await value("document.querySelector('#mission').clientHeight > 0 && !document.querySelector('#library').clientHeight"), true)
    assert.equal(await value("document.documentElement.scrollWidth"), 390)
    for (const title of ["First", "Second"]) {
      const look = await saveFrames(app.record.workspace, [solidPNG(160, 90, [11, 22, 33])])
      await recordShot(app.record.workspace, look.id, { title, source: "preview", url: "http://127.0.0.1:9010/game" })
    }
    await value("document.querySelector('[data-tab=gallery]').click()")
    await wait("document.querySelector('.tile img')?.naturalWidth > 0")
    assert.equal(await value("document.querySelectorAll('.tile').length"), 2)
    await value("document.querySelector('.stack').click()")
    await value("document.querySelector('#next').click()")
    assert.match(await value("document.querySelector('#preview small').innerText"), /2 \/ 2/)
    await value("document.querySelector('#compare').click()")
    await wait("document.querySelectorAll('.compare img').length === 2 && [...document.querySelectorAll('.compare img')].every(img => img.naturalWidth)")
    assert.equal(await value("document.querySelector('dialog').scrollWidth <= document.querySelector('dialog').clientWidth"), true)
    await value("document.querySelector('#compare').click()")
    await value("document.querySelector('#close').click();document.querySelector('#all-shots').click()")
    assert.equal(await value("document.querySelectorAll('.tile').length"), 3)
    await value("document.querySelector('.tile').click()")
    assert.equal(await value("document.querySelector('dialog').open"), true)
    await value("document.querySelector('#close').click(); document.querySelector('[data-tab=chat]').click()")
    await wait("document.querySelector('#messages').innerText.includes('Ready <b>Hello</b>')")
    await value("document.querySelector('#browse').click(); const find=document.querySelector('#find');find.value='Har';find.dispatchEvent(new Event('input'))")
    assert.equal(await value("document.querySelector('#recent').innerText"), "Harbor")
    await value("document.querySelector('#recent button').click()")
    assert.equal(await value("document.querySelector('#chat').clientHeight > 0"), true)
    await value("const draft = document.querySelector('#draft'); draft.value='uncertain'; draft.dispatchEvent(new Event('input')); document.querySelector('#send').click()")
    await wait("!document.querySelector('#uncertain').hidden && !document.querySelector('#resolve').disabled")
    assert.equal(await value("document.querySelector('#send').disabled"), true)
    assert.equal(app.sent.length, 1)
    app.root.time.archived = Date.now()
    await value("document.querySelector('#resolve').click(); document.querySelector('[data-tab=chat]').click()")
    await wait("!document.querySelector('#stale').hidden")
    assert.equal(await value("document.querySelector('#draft').value"), "uncertain")
    assert.equal(await value("document.querySelector('#send').disabled"), true)
    await value("document.querySelector('#lock').click()")
    await wait("document.querySelector('#problem').innerText.includes('Disconnected')")
    assert.equal(await value("document.querySelector('#draft').value + document.querySelector('#app').textContent.includes('Harbor')"), "false")
    assert.deepEqual(session.report.pageErrors, [])
  })
})

test("phone gallery loads nearby previews and retains the reader's place through pagination, tabs and new captures", { skip: !browser, timeout: 40000 }, async (t) => {
  const app = await project(t)
  const image = solidPNG(180, 120, [62, 99, 255])
  const capture = async (title) => {
    const shot = await saveFrames(app.record.workspace, [image])
    await recordShot(app.record.workspace, shot.id, { kind: "image", title })
  }
  for (let i = 0; i < 38; i++) await capture("Frame " + i)
  const statuses = []
  app.server.on("request", (req, res) => {
    if (req.url.endsWith("/gallery")) res.once("finish", () => statuses.push(res.statusCode))
  })
  await openPage(app.url + "#" + app.code, { browser, width: 390, height: 844, deadline: Date.now() + 30000 }, async (session) => {
    const value = async (expression) => (await session.page("Runtime.evaluate", { expression, returnByValue: true })).result?.value
    const wait = async (expression) => {
      const end = Date.now() + 7000
      while (!await value(expression)) {
        if (Date.now() > end) assert.fail(expression)
        await sleep(40)
      }
    }
    await wait("document.querySelector('#messages').innerText.includes('Ready')")
    await value("document.querySelector('[data-tab=gallery]').click()")
    await wait("document.querySelector('.tile img')?.naturalWidth > 0")
    assert.equal(await value("document.querySelectorAll('.tile').length"), 36)
    assert.equal(await value("document.querySelector('.tile:last-child img').hasAttribute('src')"), false)
    await value("const topTile=document.querySelector('.tile'); document.querySelector('#more').scrollIntoView()")
    await wait("document.querySelectorAll('.tile').length > 36 && document.querySelector('.tile:last-child img').naturalWidth > 0")
    assert.equal(await value("topTile.isConnected"), true)
    await value("const position=scrollY; document.querySelector('[data-tab=chat]').click()")
    await value("document.querySelector('[data-tab=gallery]').click()")
    await wait("position > 0 && Math.abs(scrollY-position) < 2")
    await wait("performance.getEntriesByType('resource').filter(item => item.name.endsWith('/gallery')).length >= 2")
    assert.deepEqual(statuses.slice(0, 2), [200, 304])
    // A retained tile can move in a refreshed list. Its focus and image survive.
    await value("const reading=document.querySelector('.tile:nth-child(32)'); reading.parentElement.append(reading); reading.focus()")
    await capture("Latest capture")
    await wait("document.querySelector('.tile strong').textContent === 'Latest capture'")
    assert.equal(await value("document.activeElement === reading && topTile.isConnected"), true)
    assert.equal(await value("document.querySelector('.tile:nth-child(33)') === reading && document.querySelectorAll('.tile').length === 40"), true)
    await wait("!document.querySelector('#arrivals').hidden")
    await value("reading.click()")
    assert.equal(await value("document.querySelector('#preview h2').textContent === reading.querySelector('strong').textContent"), true)
    assert.deepEqual(session.report.pageErrors, [])
  })
})

test("phone follows a live playthrough without chat and keeps a selected frame through updates", { skip: !browser, timeout: 30000 }, async (t) => {
  const app = await project(t)
  app.sessions.length = 0
  const image = solidPNG(120, 160, [78, 128, 234])
  const feeds = []
  app.feed.stream = (res) => feeds.push(res)
  const listeners = new Set()
  app.server.on("request", (req, res) => {
    if (!req.url.endsWith("/events?view=gallery")) return
    listeners.add(res)
    res.once("close", () => listeners.delete(res))
  })
  await openPage(app.url + "#" + app.code, { browser, width: 390, height: 844, deadline: Date.now() + 25000 }, async (session) => {
    const value = async (expression) => (await session.page("Runtime.evaluate", { expression, returnByValue: true })).result?.value
    const wait = async (expression) => {
      const end = Date.now() + 4000
      while (!await value(expression)) {
        if (Date.now() > end) assert.fail(expression + " " + await value("document.body.innerText"))
        await sleep(40)
      }
    }
    await wait("!document.querySelector('#app').hidden")
    await value("document.querySelector('[data-tab=gallery]').click()")
    await wait("document.querySelector('.tile img')?.naturalWidth > 0")
    const shot = await startShot(app.record.workspace, { title: "Dock", source: "agent", journey: {}, labels: ["Launch", "Dive", "Return"] })
    await shot.append(image)
    await wait("document.querySelector('.tile.pending strong')?.textContent === 'Dock'")
    assert.equal(listeners.size, 1)
    await value("document.querySelector('.tile.pending').click()")
    await wait("document.querySelector('#preview .tag')?.textContent.includes('Launch')")
    await shot.append(image)
    await wait("document.querySelector('#preview img')?.src.endsWith('-2.png') && document.querySelector('#preview .tag')?.textContent.includes('Dive')")
    await value("document.querySelector('.frames button').click()")
    const selected = await value("const pinned = document.querySelector('#preview img'); pinned.src")
    await shot.append(image)
    await wait("document.querySelector('.tile img')?.src.endsWith('-3.png') && document.querySelector('.frames')?.innerText.includes('Return')")
    assert.equal(await value("document.querySelector('#preview img').src"), selected)
    assert.equal(await value("pinned === document.querySelector('#preview img')"), true)
    await shot.finish({ title: "Finished", journey: { first: shot.id } })
    await wait("document.querySelector('#preview h2')?.textContent === 'Finished' && !document.querySelector('.tile.pending')")
    assert.equal(await value("document.querySelector('#preview img').src"), selected)
    assert.equal(await value("document.documentElement.scrollWidth"), 390)
    assert.deepEqual(feeds, [])
    await value("document.querySelector('#close').click();document.querySelector('[data-tab=chat]').click()")
    for (let i = 0; listeners.size && i < 50; i++) await sleep(30)
    assert.equal(listeners.size, 0)
    assert.deepEqual(session.report.pageErrors, [])
  })
})

test("phone discovery prefers ZeroTier, then the default private LAN, excluding public and virtual networks", async () => {
  const { phoneNetworks } = await import("../src/mobile/phone.js")
  const ipv4 = (address) => [{ family: "IPv4", address, cidr: address + "/24" }]
  const interfaces = { en0: ipv4("192.168.0.1"), wg0: ipv4("10.1.0.1"), zt0: ipv4("8.8.8.8"),
    eth1: ipv4("100.64.1.1"), docker0: ipv4("172.16.0.1"), bridge0: ipv4("192.168.1.2"), eth2: ipv4("8.8.4.4"),
    en1: [{ ...ipv4("10.0.0.2")[0], cidr: "10.0.0.2/0" }], en2: [{ ...ipv4("172.20.0.2")[0], cidr: "172.20.0.2/8" }],
    wlp2s0: ipv4("10.2.0.1"), enp2s0: ipv4("172.16.0.2"),
    ztproject: ipv4("10.5.0.1"), feth22: ipv4("172.22.0.1"), zt1: [{ address: "10.0.0.7", family: 4 }] }
  assert.deepEqual(phoneNetworks(interfaces, "wlp2s0").map((entry) => entry.name), ["ztproject", "feth22", "wlp2s0", "enp2s0", "en0"])
  assert.deepEqual(phoneNetworks({ en0: interfaces.en0 }), [{ name: "en0", address: "192.168.0.1", cidr: "192.168.0.1/24", kind: "LAN" }])
  assert.deepEqual(phoneNetworks({ docker0: interfaces.docker0, wg0: interfaces.wg0 }), [])
})

test("only one phone can claim an invitation and approval rotates its provisional cookie", async (t) => {
  const events = []
  const app = await project(t, "127.0.0.1/32", (event) => events.push(event))
  await fetch(app.url, { method: "HEAD" })
  await fetch(app.url + "client.js")
  assert.deepEqual(events, [])
  const crossSite = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }
  const navigate = async (url) => {
    const { get } = await import("node:http")
    return new Promise((resolve, reject) => get(url, { headers: crossSite }, (res) => {
      res.resume()
      resolve(res.statusCode)
    }).on("error", reject))
  }
  assert.equal(await navigate(app.url), 200)
  assert.equal(await navigate(app.url + "chat"), 403)
  await fetch(app.url)
  assert.deepEqual(events, ["page"])
  assert.equal(app.status(), "waiting")
  const post = (route, cookie = "") => fetch(app.url + route, { method: "POST", headers: {
    origin: new URL(app.url).origin, "Content-Type": "application/json", cookie }, body: JSON.stringify({ code: app.code }) })
  const mission = (cookie) => fetch(app.url + "mission", { headers: { cookie } })
  const results = await Promise.all([post("pair"), post("pair")])
  assert.deepEqual(results.map((reply) => reply.status).sort(), [200, 401])
  const claim = results.find((reply) => reply.ok)
  const provisional = claim.headers.get("set-cookie").split(";")[0]
  const { number } = await claim.json()
  await fetch(app.url)
  assert.deepEqual(events, ["page", number])
  assert.match(number, /^\d{6}$/)
  assert.equal(app.approve("000000"), false)
  assert.equal((await mission(provisional)).status, 401)
  assert.equal((await post("send", provisional)).status, 401)
  assert.deepEqual(await (await post("confirm", provisional)).json(), { number })
  assert.equal(app.approve(number), true)
  assert.equal((await post("confirm")).status, 401)
  const cookie = (await post("confirm", provisional)).headers.get("set-cookie").split(";")[0]
  assert.notEqual(cookie, provisional)
  assert.equal((await mission(provisional)).status, 401)
  assert.equal((await mission(cookie)).status, 200)
  assert.equal((await post("pair")).status, 401)
  app.stop()
  assert.equal(app.status(), "closed")
  await assert.rejects(mission(cookie))
})

test("a scanned invitation clears its fragment, shows matching digits and reconnects on reload", { skip: !browser, timeout: 30000 }, async (t) => {
  const app = await project(t, "127.0.0.1/32")
  await openPage(app.url + "#" + app.code, { browser, width: 390, height: 844, deadline: Date.now() + 25000 }, async (session) => {
    const value = async (expression) => (await session.page("Runtime.evaluate", { expression, returnByValue: true })).result?.value
    const wait = async (expression) => {
      const end = Date.now() + 6000
      while (!await value(expression)) {
        if (Date.now() > end) assert.fail(expression + " " + await value("document.body.innerText"))
        await sleep(50)
      }
    }
    await wait("document.querySelector('#number')?.innerText.length === 6")
    assert.equal(await value("location.hash"), "")
    assert.equal(await value("document.querySelector('#app').hidden"), true)
    assert.equal(app.approve(await value("document.querySelector('#number').innerText")), true)
    await wait("document.querySelector('#messages')?.innerText.includes('Ready <b>Hello</b>')")
    await session.page("Page.reload")
    await sleep(300)
    await wait("document.querySelector('#messages')?.innerText.includes('Ready <b>Hello</b>')")
    await value("document.querySelector('#lock').click()")
    await wait("document.querySelector('#problem').innerText.includes('Disconnected')")
    assert.equal(app.status(), "closed")
  })
})

test("terminal QR preserves the full invitation including quiet zone and fragment", async () => {
  const { createHash } = await import("node:crypto")
  const { inviteQR } = await import("../src/mobile/qr.js")
  // Reference rendering decoded independently with ZXing.
  const url = "http://10.123.234.121:56789/" + "A".repeat(32) + "/#" + "f".repeat(32)
  assert.equal(createHash("sha256").update(inviteQR(url) + "\n").digest("hex"), "bb3600a54c9e73b4ea714297359b4546d5dcc6a19b8fc8884f0e6a0b9beccae5")
  assert.throws(() => inviteQR("x".repeat(107)), RangeError)
})

test("phone opens a fresh chat and receives Main's reply from the installed runtime", { skip: !browser || !process.env.NURELCODE_TEST_OPENCODE, timeout: 120000 }, async (t) => {
  const { permissionSession, fakeRegistry } = await import("./fixtures/permission-session.js")
  const finish = Promise.withResolvers()
  const respond = async (res) => {
    const part = (content, reason) => "data: " + JSON.stringify({ id: "phone", object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { content }, finish_reason: reason }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }) + "\n\n"
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write(part("First words ", null))
    await Promise.race([finish.promise, sleep(8000, undefined, { ref: false })])
    res.end(part("done", "stop") + "data: [DONE]\n\n")
  }
  await permissionSession(t, { name: "phone-chat", registry: fakeRegistry(), respond, exercise: async (record) => {
    const app = await mobileServer({ record })
    try {
      await openPage(app.url + "#" + app.code, { browser, width: 390, height: 844, deadline: Date.now() + 45000 }, async (session) => {
        const value = async (expression) => (await session.page("Runtime.evaluate", { expression, returnByValue: true })).result?.value
        const wait = async (expression) => {
          const end = Date.now() + 12000
          while (!await value(expression)) {
            if (Date.now() > end) assert.fail(expression + " " + await value("document.body.innerText"))
            await sleep(60)
          }
        }
        await wait("!document.querySelector('#app').hidden")
        await value("document.querySelector('#new').click()")
        await wait("!document.querySelector('#chat').hidden && !document.querySelector('#draft').disabled && !document.querySelector('#new').disabled")
        await value("const draft = document.querySelector('#draft'); draft.value='Hello from my phone'; draft.dispatchEvent(new Event('input')); document.querySelector('#send').click()")
        await wait("document.querySelector('.streaming')?.textContent.includes('First words')")
        await session.page("Page.reload")
        await sleep(250)
        await wait("document.querySelector('.streaming')?.textContent.includes('First words')")
        finish.resolve()
        await wait("document.querySelector('#messages').innerText.includes('First words done') && !document.querySelector('.streaming')")
        assert.equal(await value("document.querySelectorAll('.message.user').length"), 1)
        assert.equal(await value("document.querySelectorAll('.message.assistant').length"), 1)
        await wait("document.querySelector('#metrics').textContent.includes('tok/s')")
        // The pinned runtime must expose Main's completion and exact parent even after a reconnect.
        const history = (await session.page("Runtime.evaluate", { expression: "fetch('chat').then(r => r.json()).then(data => data.messages)",
          awaitPromise: true, returnByValue: true })).result.value
        assert.ok(history[0].id)
        assert.equal(history.at(-1).answerTo, history[0].id)
        for (const [width, height] of [[320, 568], [740, 320], [844, 390], [768, 1024], [1280, 740]]) {
          await session.page("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: true })
          await sleep(50)
          assert.ok(await value("document.documentElement.scrollWidth <= innerWidth && document.querySelector('#send').getBoundingClientRect().bottom <= innerHeight && document.querySelector('#messages').clientHeight > 60"), String(width))
          assert.ok(await value("[...document.querySelectorAll('nav button')].every(button => button.offsetHeight <= 65 && button.scrollWidth <= button.clientWidth)"), String(width))
        }
        assert.deepEqual(session.report.pageErrors, [])
      })
    } finally { app.stop() }
  } })
})

test("mobile activity keeps ordinary user summaries and reports progress without tool arguments or reasoning", async (t) => {
  const app = await project(t)
  const origin = new URL(app.url).origin
  const paired = await fetch(app.url + "pair", { method: "POST", headers: { origin, "Content-Type": "application/json" }, body: JSON.stringify({ code: app.code }) })
  const cookie = paired.headers.get("set-cookie").split(";")[0]
  const chat = (headers = {}) => fetch(app.url + "chat", { headers: { cookie, ...headers } })
  const sessionID = app.root.id
  app.feed.states[sessionID] = { type: "busy" }
  app.feed.rows = [
    { info: { role: "user", sessionID, summary: { diffs: [] }, time: { created: 1000 } }, parts: [{ type: "text", text: "Inspect" }] },
    { info: { role: "assistant", sessionID, time: { created: 1200, completed: 3200 }, tokens: { output: 80 } },
      parts: [{ type: "reasoning", text: "private" }, { type: "tool", tool: "workflow_image_view", state: { status: "running", input: "private" } }] },
  ]
  const first = await chat()
  const data = await first.json()
  assert.deepEqual(data.messages.map((item) => item.text), ["Inspect"])
  assert.equal(data.activity.phase, "Running image view")
  assert.equal(data.activity.rate, 40)
  assert.ok(!JSON.stringify(data).includes("private"))
  const match = { "If-None-Match": first.headers.get("etag") }
  assert.equal((await chat(match)).status, 304)
  app.feed.asks.push({ sessionID })
  assert.equal((await (await chat(match)).json()).activity.waiting, true)
  app.feed.asks = []
  app.feed.states = {}
  app.feed.rows.at(-1).info.error = { name: "APIError" }
  assert.match((await (await chat()).json()).activity.phase, /Main failed/)
})

test("phone shares one host feed, forwards only announced assistant text and revokes streams on logout", { timeout: 10000 }, async (t) => {
  const app = await project(t)
  const origin = new URL(app.url).origin
  const post = (route, cookie = "") => fetch(app.url + route, { method: "POST", headers: { origin, "Content-Type": "application/json", cookie }, body: JSON.stringify({ code: app.code }) })
  const cookie = (await post("pair")).headers.get("set-cookie").split(";")[0]
  const feeds = []
  app.feed.stream = (res) => feeds.push(res)
  const open = async () => {
    const response = await fetch(app.url + "events?id=ses_main", { headers: { cookie }, signal: AbortSignal.timeout(8000) })
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    const head = await reader.read()
    assert.match(head.value, /connected/)
    return reader
  }
  const first = await open()
  const second = await open()
  const gallery = await fetch(app.url + "events?view=gallery", { headers: { cookie }, signal: AbortSignal.timeout(8000) })
  const captures = gallery.body.pipeThrough(new TextDecoderStream()).getReader()
  let received = ""
  while (!received.includes('"ready":true')) {
    const next = await captures.read()
    assert.equal(next.done, false)
    received += next.value
  }
  assert.equal(feeds.length, 1)
  const send = (type, properties) => feeds[0].write("data: " + JSON.stringify({ type, properties }) + "\n\n")
  const sessionID = app.root.id
  const messageID = "msg_visible"
  send("message.updated", { info: { sessionID, id: messageID, role: "assistant" } })
  const part = { sessionID, messageID, type: "text", time: { start: Date.now() }, text: "" }
  const delta = { sessionID, messageID, field: "text", delta: "hidden" }
  for (const excluded of [{ type: "reasoning" }, { synthetic: true }, { ignored: true }, { messageID: "msg_unknown" }, { sessionID: "ses_other" }]) {
    send("message.part.updated", { part: { ...part, id: "prt_secret", ...excluded } })
    send("message.part.delta", { ...delta, partID: "prt_secret" })
  }
  send("message.part.updated", { part: { ...part, id: "prt_visible" } })
  send("message.part.delta", { ...delta, partID: "prt_visible", sessionID: "ses_other" })
  for (const text of ["Visible", " text"]) send("message.part.delta", { ...delta, partID: "prt_visible", delta: text })
  for (const reader of [first, second]) {
    let received = ""
    while (!received.includes("Visible text")) {
      const next = await reader.read()
      assert.equal(next.done, false)
      received += next.value
    }
    assert.doesNotMatch(received, /hidden|prt_secret/)
  }
  assert.equal((await post("logout", cookie)).status, 200)
  assert.equal((await first.read()).done, true)
  assert.equal((await second.read()).done, true)
  assert.equal((await captures.read()).done, true)
})

test("a phone can reload mid-approval and open chat before an event stream is available", { skip: !browser, timeout: 30000 }, async (t) => {
  const app = await project(t, "127.0.0.1/32")
  const requests = []
  app.server.on("request", (req) => requests.push(req.url.split("/").at(-1).split("?")[0]))
  await openPage(app.url + "#" + app.code, { browser, width: 390, height: 844, deadline: Date.now() + 24000 }, async (session) => {
    const value = async (expression) => (await session.page("Runtime.evaluate", { expression, returnByValue: true })).result?.value
    const wait = async (expression) => {
      const end = Date.now() + 6000
      while (!await value(expression)) {
        if (Date.now() > end) assert.fail(expression + " " + await value("document.body.innerText"))
        await sleep(50)
      }
    }
    await wait("!document.querySelector('#verify').hidden")
    const number = await value("document.querySelector('#number').textContent")
    assert.match(number, /^\d{6}$/)
    assert.equal(requests.includes("events"), false)
    await session.page("Page.reload")
    await wait("performance.getEntriesByType('navigation')[0].type === 'reload' && !document.querySelector('#verify').hidden")
    assert.equal(await value("document.querySelector('#number').textContent"), number)
    assert.equal(requests.filter((item) => item === "pair").length, 1)
    assert.equal(app.approve(number), true)
    await wait("document.querySelector('#messages').innerText.includes('Hello')")
    assert.equal(app.sent.length, 0)
    assert.ok(requests.indexOf("chat") < requests.indexOf("events") || !requests.includes("events"))
  })
})

test("a draft predating another device's first chat stays new and a partial snapshot preserves the stream", { skip: !browser, timeout: 30000 }, async (t) => {
  const app = await project(t)
  app.sessions.length = 0
  const feeds = []
  app.feed.stream = (res) => feeds.push(res)
  await openPage(app.url + "#" + app.code, { browser, width: 360, height: 740, deadline: Date.now() + 25000 }, async (session) => {
    const value = async (expression) => {
      const reply = await session.page("Runtime.evaluate", { expression, returnByValue: true, userGesture: true })
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
      return reply.result.value
    }
    const wait = async (expression) => {
      const end = Date.now() + 6000
      while (!await value(expression)) {
        if (Date.now() > end) assert.fail(expression + " " + await value("document.body.innerText"))
        await sleep(40)
      }
    }
    await wait("!document.querySelector('#app').hidden")
    await value("const draft=document.querySelector('#draft');draft.value='Only in a new chat';draft.dispatchEvent(new Event('input'))")
    app.sessions.push({ ...app.root, id: "ses_remote", title: "Created elsewhere" })
    await value("window.dispatchEvent(new Event('online'))")
    await wait("document.querySelector('#sessions').selectedOptions[0]?.text.includes('New chat')")
    app.sessions.push(app.root)
    const sessionID = app.root.id
    app.feed.states[sessionID] = { type: "busy" }
    app.feed.rows = []
    await value("document.querySelector('#send').click()")
    await wait("document.querySelector('#sessions').value === 'ses_main'")
    assert.equal(app.sent.length, 1)
    assert.equal(app.sent[0].parts[0].text, "Only in a new chat")
    const until = Date.now() + 3000
    while (!feeds.length && Date.now() < until) await sleep(25)
    assert.equal(feeds.length, 1)
    const messageID = "msg_stream"
    const send = (type, properties) => feeds[0].write("data: " + JSON.stringify({ type, properties }) + "\n\n")
    const part = { sessionID, messageID, id: "prt_text", type: "text", time: { start: Date.now() }, text: "First" }
    const info = { id: messageID, sessionID, role: "assistant", time: { created: Date.now() } }
    send("message.updated", { info })
    send("message.part.updated", { part })
    await wait("document.querySelector('.streaming .copy')?.innerText === 'First'")
    app.feed.rows = [
      { info: { role: "user", id: app.sent[0].messageID, sessionID, time: { created: Date.now() } }, parts: [{ type: "text", text: "Acknowledged by host" }] },
      { info, parts: [part] },
    ]
    await value("window.dispatchEvent(new Event('online'))")
    await wait("document.querySelectorAll('#messages .assistant').length === 1 && document.querySelector('#messages .user .copy')?.innerText === 'Acknowledged by host'")
    const delta = (text) => send("message.part.delta", { sessionID, messageID, field: "text", partID: part.id, delta: text })
    delta(" word")
    await wait("document.querySelector('.streaming .copy')?.innerText === 'First word'")
    send("message.part.updated", { part: { ...part, text: "First word" } })
    await sleep(100)
    delta(" complete")
    await wait("document.querySelector('.streaming .copy')?.innerText === 'First word complete'")
    assert.equal(await value("document.querySelectorAll('#messages .assistant').length"), 1)
    assert.equal(feeds.length, 1)
    assert.deepEqual(session.report.pageErrors, [])
  })
})

test("late phone acknowledgements and errors cannot change a newer send after reconnect", { skip: !browser, timeout: 30000 }, async (t) => {
  const app = await project(t)
  const held = []
  app.feed.hold = (res) => held.push(res)
  await openPage(app.url + "#" + app.code, { browser, width: 390, height: 844, deadline: Date.now() + 25000 }, async (session) => {
    const value = async (expression) => {
      const reply = await session.page("Runtime.evaluate", { expression, returnByValue: true })
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
      return reply.result.value
    }
    const wait = async (ready) => {
      const end = Date.now() + 4500
      while (!await ready()) {
        if (Date.now() > end) assert.fail(await value("document.body.innerText"))
        await sleep(35)
      }
    }
    await wait(() => value("!document.querySelector('#app').hidden"))
    await value("const draft = document.querySelector('#draft'), check = document.querySelector('#resolve')")
    const send = async (text) => {
      const count = held.length
      await value(`draft.value = ${JSON.stringify(text)};draft.dispatchEvent(new Event('input'));document.querySelector('#send').click()`)
      await wait(() => held.length > count)
    }
    const reconnect = async () => {
      await value("window.dispatchEvent(new Event('offline'));window.dispatchEvent(new Event('online'))")
      await wait(() => value("!check.disabled && !document.querySelector('#uncertain').hidden"))
      await value("check.click()")
    }
    const finish = async (index, status) => {
      held[index].writeHead(status).end()
      await wait(() => value(`performance.getEntriesByType("resource").filter(entry => entry.name.endsWith("/send")).length > ${index}`))
    }
    await send("First")
    await reconnect()
    await send("Second")
    await finish(0, 204)
    assert.equal(await value("draft.disabled && draft.value"), "Second")
    await reconnect()
    await send("Third")
    await finish(1, 503)
    assert.equal(await value("draft.disabled && draft.value"), "Third")
    await finish(2, 204)
    await wait(() => value("!draft.disabled && !draft.value && document.querySelector('#messages .user .copy')?.innerText === 'Third'"))
    assert.deepEqual(app.sent.map((item) => item.parts[0].text), ["First", "Second", "Third"])
    assert.deepEqual(session.report.pageErrors, [])
  })
})

test("paired dictation stays a draft and only the explicitly requested Main answer can be heard once", async (t) => {
  const app = await project(t)
  const calls = []
  const { projectScope } = await import("../src/project-scope.js")
  const scope = await projectScope(app.record.workspace, process.env, true)
  removeLast(t, scope.file)
  const file = path.join(app.record.workspace, "voice.json")
  const audio = Buffer.concat([Buffer.from([255, 251, 144, 0]), Buffer.alloc(413)])
  const voice = createServer(async (req, res) => {
    const data = []
    for await (const chunk of req) data.push(chunk)
    calls.push({ path: req.url, headers: req.headers, body: Buffer.concat(data).toString() })
    res.setHeader("content-type", "application/json")
    if (req.url === "/v1/audio/transcriptions/capabilities") return res.end(JSON.stringify({ model: "ear", resident: true, input_formats: ["audio/webm"], max_bytes: 500, response_formats: ["json"] }))
    if (req.url === "/v1/audio/transcriptions") return res.end(JSON.stringify({ text: "Check the release." }))
    if (req.url === "/v1/audio/speech/capabilities") return res.end(JSON.stringify({ models: [
      { model: "busy", resident: false, max_chars: 500, response_formats: ["mp3"] },
      { model: "speaker", resident: true, max_chars: 300, response_formats: ["mp3"] },
    ] }))
    if (req.url === "/v1/audio/speech") {
      res.setHeader("content-type", "audio/mpeg")
      return res.end(audio)
    }
    res.writeHead(404).end()
  }).listen(0, "127.0.0.1")
  await once(voice, "listening")
  t.after(() => voice.close())
  const apiKeyEnv = "NUREL_TEST_MOBILE_VOICE_KEY"
  process.env[apiKeyEnv] = "test-only-voice"
  t.after(() => { delete process.env[apiKeyEnv] })
  await writeFile(file, JSON.stringify({ version: 1, main: "lab/main", specialists: {}, providers: {
    lab: { kind: "nurel", baseURL: "http://127.0.0.1:" + voice.address().port + "/v1", apiKeyEnv, models: { main: { id: "@main", tools: true } } },
  } }))
  app.record.env = { NUREL_WORKFLOW_REGISTRY: file, NUREL_PROJECT_SCOPE: scope.id }
  const origin = new URL(app.url).origin
  const post = (route, body, cookie, mime = "application/json") => fetch(app.url + route, { method: "POST",
    headers: { "content-type": mime, origin, ...cookie && { cookie } }, body: typeof body === "string" ? body : JSON.stringify(body) })
  const dictate = (cookie) => post("voice/transcribe", "sound", cookie, "audio/webm;codecs=opus")
  assert.equal((await dictate()).status, 401)
  const cookie = (await post("pair", { code: app.code })).headers.get("set-cookie").split(";")[0]
  assert.equal((await post("voice/transcribe", "text", cookie, "text/plain")).status, 415)
  assert.equal(calls.length, 0)
  assert.deepEqual(await (await dictate(cookie)).json(), { text: "Check the release." })
  assert.match(calls[1].body, /name="file"; filename="recording.webm"/)
  assert.match(calls[1].body, /\bear\b/)
  assert.equal(app.sent.length, 0)
  const id = app.root.id
  const send = async (speak) => (await (await post("send", { id, text: "Check the release.", speak }, cookie)).json()).receipt
  const reply = (receipt) => post("voice/reply", { id, receipt, input: "arbitrary narration" }, cookie)
  const snapshot = async () => (await (await fetch(app.url + "chat?id=" + id, { headers: { cookie } })).json()).messages.at(-1)
  assert.equal((await reply(await send(false))).status, 409)
  assert.deepEqual(app.sent.at(-1).parts, [{ type: "text", text: "Check the release." }])
  const receipt = await send(true)
  const parts = app.sent.at(-1).parts
  assert.equal(parts[0].text, "Check the release.")
  assert.equal(parts[1].synthetic, true)
  assert.match(parts[1].text, /Voice mode for this turn only/)
  const now = Date.now()
  const info = { role: "assistant", sessionID: id, agent: "nurel", id: "msg_reply", parentID: receipt, time: { created: now, completed: now + 1 }, finish: "stop" }
  app.feed.rows = [{ info: { role: "user", id: receipt, time: { created: now - 1 }, sessionID: id }, parts: [{ type: "text", text: "Check the release." }] },
    { info, parts: [{ type: "reasoning", text: "hidden reasoning" }, { type: "text", text: "The fix is ready. I updated eight files. All 38 checks passed. The build took ten seconds. Deployment is still blocked." },
      { type: "text", text: "hidden extra", synthetic: true }] }]
  for (const change of [{ agent: "coder" }, { finish: "tool-calls" }, { error: { name: "MessageAbortedError" } }, { parentID: "different" }, { time: { created: now } }]) {
    app.feed.rows[1].info = { ...info, ...change }
    assert.equal((await snapshot()).answerTo, undefined)
  }
  app.feed.rows[1].info = info
  app.feed.states[id] = { type: "busy" }
  assert.equal((await snapshot()).answerTo, undefined)
  delete app.feed.states[id]
  assert.equal((await snapshot()).answerTo, receipt)
  assert.equal((await reply("another")).status, 409)
  const heard = await reply(receipt)
  assert.equal(heard.status, 200)
  assert.deepEqual(Buffer.from(await heard.arrayBuffer()), audio)
  assert.equal((await reply(receipt)).status, 409)
  assert.equal(calls.length, 4)
  assert.equal(JSON.parse(calls[3].body).input, "The fix is ready. Deployment is still blocked.")
  assert.equal(JSON.parse(calls[3].body).model, "speaker")
  for (const call of calls) {
    assert.equal(call.headers.authorization, "Bearer test-only-voice")
    assert.equal(call.headers["x-nurel-project"], scope.id)
    assert.equal(call.headers.cookie, undefined)
  }
  const next = await send(true)
  const lead = "Scene reload costs most of the frame time. See the profiling plan."
  app.feed.rows = [{ info: { role: "user", id: next, time: { created: now }, sessionID: id }, parts: [{ type: "text", text: "Check the scene." }] },
    { info: { ...info, id: "msg_large", parentID: next }, parts: [{ type: "text", text: lead + "\n\n## Profiling plan\n" + "No errors in frame.\n".repeat(1800) }] }]
  const preview = await snapshot()
  assert.equal(preview.text.length, 24000)
  assert.equal(preview.truncated, true)
  assert.equal(preview.voiceComplete, true)
  assert.equal(preview.voiceText, undefined)
  assert.equal((await reply(next)).status, 200)
  assert.equal(JSON.parse(calls.at(-1).body).input, lead)
  assert.equal((await reply(next)).status, 409)
  const count = calls.length
  app.record.env.NUREL_PROJECT_SCOPE = undefined
  assert.equal((await dictate(cookie)).status, 503)
  assert.equal(calls.length, count)
})

test("Mac phone choices distinguish two Wi-Fi cards from Ethernet without guessing from en0", async () => {
  const { macPhoneNetworks, phoneNetworks } = await import("../src/mobile/phone.js")
  const local = phoneNetworks(Object.fromEntries(["en0", "en1", "en4"].map((name, i) =>
    [name, [{ family: 4, address: "192.168.1." + (i + 2), netmask: "255.255.255.0" }]])), "en4")
  const ports = "Hardware Port: Ethernet\nDevice: en0\n\nHardware Port: Wi-Fi\nDevice: en1\n\nHardware Port: USB Wi-Fi\nDevice: en4\n"
  assert.deepEqual(macPhoneNetworks(local, ports).map(row => [row.label, row.address]), [
    ["USB Wi-Fi · en4", "192.168.1.4"], ["Ethernet · en0", "192.168.1.2"], ["Wi-Fi · en1", "192.168.1.3"],
  ])
  assert.deepEqual(macPhoneNetworks(local, ""), local)
})

test("phone discovery prefers reachable Windows adapters over WSL NAT and reuses mirrored addresses", async () => {
  const { phoneNetworks, windowsNetworks } = await import("../src/mobile/phone.js")
  const local = phoneNetworks({
    eth0: [{ family: 4, address: "172.24.53.10", cidr: "172.24.53.10/20" }],
    en0: [{ family: 4, address: "192.168.1.2", cidr: null, netmask: "255.255.255.0" }],
    en1: [{ family: 4, address: "10.1.0.1", netmask: "255.0.255.0" }],
  })
  assert.equal(local.length, 2)
  const wifi = { name: "Wi-Fi maison", address: "192.168.4.3", bits: 24 }
  const rows = windowsNetworks(local, [wifi, wifi, { ...wifi, address: "8.8.8.8" }, { ...wifi, bits: 8 },
    { name: "Wi-Fi 2", address: "192.168.1.2", bits: 24 }])
  assert.deepEqual(rows, [
    { name: "Windows · Wi-Fi maison", kind: "LAN", windows: true, address: wifi.address, cidr: wifi.address + "/24" },
    { name: "en0", label: "Windows · Wi-Fi 2", kind: "LAN", address: "192.168.1.2", cidr: "192.168.1.2/24" },
  ])
  assert.deepEqual(windowsNetworks(local, []), [])
})

test("a Windows relay serves the selected origin, keeps the WSL port local and closes with pairing", async t => {
  const app = await project(t)
  const outside = "http://192.168.4.3:52110"
  let closed = false
  const link = await mobileServer({ record: app.record, phone: "127.0.0.1/32", relay: async (port, proof) => {
    const probe = await fetch(`http://127.0.0.1:${port}/nurel-phone-probe`)
    assert.equal(probe.headers.get("x-nurel-bridge"), proof)
    return { origin: outside, close: () => { closed = true } }
  } })
  t.after(() => link.stop())
  assert.equal(new URL(link.url).origin, outside)
  assert.equal(link.server.address().address, "127.0.0.1")
  const local = "http://127.0.0.1:" + link.port
  assert.equal((await fetch(local + new URL(link.url).pathname)).status, 403)
  assert.equal((await fetch(local + "/nurel-phone-probe")).headers.get("x-nurel-bridge"), null)
  const done = once(link.server, "close")
  link.stop()
  await done
  assert.equal(closed, true)
  await assert.rejects(mobileServer({ record: app.record, phone: "192.168.4.3/24", relay: async () => {} }), /local pairing listener/)
})
