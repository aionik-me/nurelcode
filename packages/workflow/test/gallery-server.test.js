import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import http from "node:http"
import net from "node:net"
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { cpus, loadavg, tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { createHash } from "node:crypto"
import { gunzipSync } from "node:zlib"
import vm from "node:vm"
import { testBrowser } from "./fixtures/browser.js"
import { openPage } from "../src/app-view.js"
import { PAGE } from "../src/gallery-model.js"
import { FIRST_SHOTS, clipLength, galleryAssets } from "../src/gallery-page.js"
// Script and styles are cached separately. Bound the initial document with long reviews.
const PAGE_BUDGET = 100_000
import { CONNECTIONS, galleryData, startGallery } from "../src/gallery-server.js"
import { readLibrary, updateImage } from "../src/image-library.js"
import { buildMotionRecord, captureBudget, planMotion, validateMotionSpec } from "../src/motion.js"
import { recordShot, saveClip, saveFrames, screenshotsFolder } from "../src/screenshots.js"
import { loadThemes } from "../src/theme.js"
import { WEB_GROUNDS, cssVars, webLook } from "../src/web-look.js"
import { motionSpec } from "./fixtures/motion-subject.js"
import { solidPNG } from "./fixtures/solid-png.js"
import { activeReview } from "./fixtures/team-review.js"
import { removeLast } from "./fixtures/remove-last.js"

// A raw request on its own connection, so the Host header and an undecoded path go exactly as given.
function request(port, { method = "GET", target = "/", host = `localhost:${port}`, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const sent = http.request({ host: "127.0.0.1", port, method, path: target, headers: { host, ...headers }, agent: false }, (response) => {
      const chunks = []
      response.on("data", (chunk) => chunks.push(chunk))
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }))
    })
    sent.on("error", reject)
    sent.end(body)
  })
}

async function reviewedShots(t) {
  const setup = await activeReview(t)
  const workspace = setup.store.workspace
  await setup.store.withStoreLock(() => setup.store.records("review-verdicts").write(`${setup.reviewID}.json`,
    { version: 1, reviewID: setup.reviewID, approved: false, findings: "The <button> is clipped in src/Login.tsx:12", createdAt: Date.now() }))
  const saved = await saveFrames(workspace, [Buffer.from("frame-one"), Buffer.from("frame-two")])
  const id = path.basename(saved.files[0], ".png")
  await recordShot(workspace, id, { source: "agent", agent: "nurel", task: { id: setup.task.id, title: "Login <page>", state: "reviewing" },
    review: { id: setup.reviewID, round: 1, reviewer: "code-review", active: true }, url: "http://localhost:5174/", viewport: { width: 1280, height: 800 },
    question: "Is the button visible?", description: "The form shows; the <button> is cut off.", consoleErrors: ["TypeError: <x> is undefined"], pageErrors: [], failedRequests: [] })
  return { setup, workspace, id }
}

test("the gallery serves only with its token, at localhost, read-only, and only this project's screenshots", async (t) => {
  const shots = await reviewedShots(t)
  const outside = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-gallery-outside-")))
  removeLast(t, outside)
  await writeFile(path.join(outside, "secret.png"), "secret")
  await symlink(path.join(outside, "secret.png"), path.join(shots.workspace, ".nurel", "screenshots", "view-9-99999999.png"))
  const gallery = await startGallery({ workspace: shots.workspace })
  t.after(() => gallery.close())
  assert.match(gallery.url, new RegExp(`^http://localhost:${gallery.port}/\\?t=[A-Za-z0-9_-]{32}$`))
  const token = gallery.token
  assert.equal((await request(gallery.port)).status, 403, "no token")
  assert.equal((await request(gallery.port, { target: "/?t=wrong" })).status, 403, "wrong token")
  assert.equal((await request(gallery.port, { target: `/?t=${token}x` })).status, 403, "longer token")
  assert.equal((await request(gallery.port, { target: `/?t=${token}`, host: `evil.example:${gallery.port}` })).status, 403, "another host name")
  assert.equal((await request(gallery.port, { method: "POST", target: `/?t=${token}` })).status, 405)
  const page = await request(gallery.port, { target: `/?t=${token}&view=tasks` })
  assert.equal(page.status, 200)
  assert.match(page.headers["content-security-policy"], /default-src 'none'/)
  assert.equal(page.headers["referrer-policy"], "no-referrer")
  const html = page.body.toString()
  // The task's current title and state, from the team's records, over the ones recorded with the shot.
  assert.match(html, /<h2>API<\/h2>\n<div class="pills"><span class="pill t-info">in review<\/span><span class="pill who w-coder">glm-coder<\/span><span class="pill mono" title="task-[0-9a-f]{32}">task-[0-9a-f]{8}<\/span>/)
  assert.match(html, /<span class="pill t-bad">rejected<\/span><b>Review \?<\/b><span class="muted">code-review<\/span>/)
  assert.match(html, /The form shows; the &lt;button&gt; is cut off\./)
  assert.match(html, /The &lt;button&gt; is clipped in src\/Login\.tsx:12/)
  assert.match(html, /<li><b>console<\/b>TypeError: &lt;x&gt; is undefined<\/li>/)
  assert.match(html, /<p class="ask" data-label="Review question">Is the button visible\?<\/p>/)
  assert.match(html, new RegExp(`<div class="lead"><a class="f" href="/shot/${shots.id}\\.png\\?t=${token}" data-i="0" data-cap="frame 1 of 2"><img src="/thumb/${shots.id}\\.png\\?t=${token}" width="1280" height="800" alt="frame 1 of 2" loading="lazy" decoding="async"></a>`))
  assert.ok(!html.includes("<button>") && !html.includes("<x>"), "nothing from a record is markup")
  const frame = await request(gallery.port, { target: `/shot/${shots.id}-2.png?t=${token}` })
  assert.equal(frame.status, 200)
  assert.equal(frame.headers["content-type"], "image/png")
  assert.equal(frame.body.toString(), "frame-two")
  assert.equal((await request(gallery.port, { method: "HEAD", target: `/shot/${shots.id}.png?t=${token}` })).status, 200)
  assert.equal((await request(gallery.port, { target: `/shot/${shots.id}.png` })).status, 403, "pictures need the token too")
  // A frame the thumbnail worker cannot shrink (these bytes are no PNG) is served as it is.
  const thumb = await request(gallery.port, { target: `/thumb/${shots.id}-2.png?t=${token}` })
  assert.deepEqual([thumb.status, thumb.headers["content-type"], thumb.body.toString()], [200, "image/png", "frame-two"])
  // Every route of the page answers only with the token, at the listener's own host, read-only.
  for (const route of ["/data", "/list?view=tasks", "/cards?ids=" + shots.id, "/progress?g=x", "/search?q=button", `/thumb/${shots.id}.png`]) {
    const joiner = route.includes("?") ? "&" : "?"
    assert.equal((await request(gallery.port, { target: route })).status, 403, `${route} without the token`)
    assert.equal((await request(gallery.port, { target: `${route}${joiner}t=${token}`, host: `evil.example:${gallery.port}` })).status, 403, `${route} at another host`)
    assert.equal((await request(gallery.port, { method: "POST", target: `${route}${joiner}t=${token}` })).status, 405, `${route} is read-only`)
    assert.equal((await request(gallery.port, { target: `${route}${joiner}t=${token}` })).status, 200, route)
  }
  for (const target of [`/shot/..%2F..%2F..%2Fetc%2Fpasswd?t=${token}`, `/shot/%2E%2E%2Fteam%2Fmanifest.json?t=${token}`, `/shot/view-9-99999999.png?t=${token}`,
    `/shot/${shots.id}.json?t=${token}`, `/../../etc/passwd?t=${token}`, `/shot/%E0%A4%A?t=${token}`, `/shot/a/b?t=${token}`, `/thumb/..%2F..%2Fetc%2Fpasswd?t=${token}`,
    `/thumb/view-9-99999999.png?t=${token}`, `/thumb/${shots.id}.trace.json?t=${token}`]) {
    const answer = await request(gallery.port, { target })
    assert.equal(answer.status, 404, target)
    assert.ok(!answer.body.toString().includes("secret"), target)
  }
})

test("a video shot plays its clip in its card, served with the byte ranges a player seeks by, with the token, and only its own", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-gallery-clip-")))
  removeLast(t, workspace)
  const saved = await saveFrames(workspace, [Buffer.from("frame-one"), Buffer.from("frame-two")])
  const id = path.basename(saved.files[0], ".png")
  const video = path.join(workspace, "intro.mp4")
  await writeFile(video, Buffer.from("0123456789abcdef"))
  const clip = await saveClip(workspace, id, video)
  assert.equal(clip, `${id}.mp4`)
  await recordShot(workspace, id, { kind: "video", source: "video", agent: "nurel", file: "intro.mp4", clip, prompt: "An intro", sound: "a low engine hum" })
  // A take the project does not hold: its clip is kept, its file is gone.
  const other = path.basename((await saveFrames(workspace, [Buffer.from("take-frame")])).files[0], ".png")
  await writeFile(path.join(workspace, "draft.mp4"), "a discarded draft")
  await recordShot(workspace, other, { kind: "video", source: "video", agent: "nurel", file: "draft.mp4", clip: await saveClip(workspace, other, path.join(workspace, "draft.mp4")), prompt: "A draft" })
  await rm(path.join(workspace, "draft.mp4"))
  const gallery = await startGallery({ workspace })
  t.after(() => gallery.close())
  const token = gallery.token
  const page = await request(gallery.port, { target: `/?t=${token}` })
  assert.match(page.headers["content-security-policy"], /media-src 'self'/)
  assert.match(page.body.toString(), new RegExp(`<div class="lead clip"><video preload="none" playsinline src="/clip/${id}\\.mp4\\?t=${token}"[^>]*></video><img src="/thumb/${id}\\.png\\?t=${token}"`))
  assert.doesNotMatch(page.body.toString(), /poster=|<img src="\/shot\//)
  // The gallery tells the video the project holds from a take, by content.
  const card = (shot) => page.body.toString().split(`id="${shot}"`)[1].split("</article>")[0]
  assert.match(card(id), /<p class="use">In the project: <span class="mono">intro\.mp4<\/span><\/p>/)
  assert.match(card(id), /Sound asked: a low engine hum/)
  assert.match(card(other), /take, not in the project/)
  assert.match(page.body.toString(), new RegExp(`<article class="shot take" id="${other}"`))
  const whole = await request(gallery.port, { target: `/clip/${id}.mp4?t=${token}` })
  assert.deepEqual([whole.status, whole.headers["content-type"], whole.headers["accept-ranges"], whole.body.toString()], [200, "video/mp4", "bytes", "0123456789abcdef"])
  const part = await request(gallery.port, { target: `/clip/${id}.mp4?t=${token}`, headers: { range: "bytes=4-7" } })
  assert.deepEqual([part.status, part.headers["content-range"], part.body.toString()], [206, "bytes 4-7/16", "4567"])
  const tail = await request(gallery.port, { target: `/clip/${id}.mp4?t=${token}`, headers: { range: "bytes=-3" } })
  assert.deepEqual([tail.status, tail.body.toString()], [206, "def"])
  assert.equal((await request(gallery.port, { target: `/clip/${id}.mp4?t=${token}`, headers: { range: "bytes=99-" } })).status, 416)
  assert.equal((await request(gallery.port, { target: `/clip/${id}.mp4` })).status, 403, "the clip needs the token")
  for (const target of [`/clip/${id}.png?t=${token}`, `/clip/..%2Fintro.mp4?t=${token}`, `/clip/view-9-99999999.mp4?t=${token}`])
    assert.equal((await request(gallery.port, { target })).status, 404, target)
})

test("a video card's length comes from its record, as the player cannot read one before it is played", () => {
  assert.deepEqual(["3.04", 3.71, 25.925, 65.2, "0", undefined, "x"].map((seconds) => clipLength({ seconds })), ["3.04 s", "3.71 s", "25.9 s", "1:05", undefined, undefined, undefined])
})

test("the video theater reads a video's review and acts on it only from the gallery's own page: a frame saved, a note to the agent that made it, a take put in the project", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-gallery-theater-")))
  removeLast(t, workspace)
  const saved = await saveFrames(workspace, [Buffer.from("frame-one")])
  const id = path.basename(saved.files[0], ".png")
  await writeFile(path.join(workspace, "take.mp4"), Buffer.from("the take's bytes"))
  await recordShot(workspace, id, { kind: "video", source: "video", agent: "nurel", session: "ses_maker", file: "take.mp4", clip: await saveClip(workspace, id, path.join(workspace, "take.mp4")),
    prompt: "A biplane", fps: 24, seconds: "2.04", plan: { camera: "static" }, motionTable: "0.0-0.5 s: camera still", warnings: ["ignores negations (negation_camera)"] })
  const told = []
  const gallery = await startGallery({ workspace, links: { onAction: async (action) => { told.push([action.shot.session, action.text]); return { queued: true } } } })
  t.after(() => gallery.close())
  const token = gallery.token
  const page = (await request(gallery.port, { target: `/?t=${token}` })).body.toString()
  assert.match(page, new RegExp(`data-theater="${id}"`), "a video card opens the theater")
  assert.match(page, /id="theater"/)
  assert.match(page, /static camera/)
  const info = JSON.parse((await request(gallery.port, { target: `/info?t=${token}&id=${id}` })).body.toString())
  assert.deepEqual([info.clip, info.fps, info.plan, info.motionTable, info.warnings], [`${id}.mp4`, 24, { camera: "static" }, "0.0-0.5 s: camera still", ["ignores negations (negation_camera)"]])
  const origin = `http://localhost:${gallery.port}`
  const act = (body, headers = {}) => request(gallery.port, { target: `/action?t=${token}`, method: "POST", headers: { origin, "content-type": "application/json", host: `localhost:${gallery.port}`, ...headers }, body: JSON.stringify(body) })
  // Only the gallery's page may act: another origin, none, or a form post is refused.
  assert.equal((await act({ kind: "tell", id, text: "x" }, { origin: "http://elsewhere.example" })).status, 403)
  assert.equal((await act({ kind: "tell", id, text: "x" }, { "content-type": "text/plain" })).status, 415)
  assert.equal((await request(gallery.port, { target: `/action?t=${token}`, method: "POST" })).status, 403)
  // A note at a moment goes to the session that made the video, queued while it is busy.
  const note = JSON.parse((await act({ kind: "tell", id, at: 1.25, text: "It rolls tail-first here" })).body.toString())
  assert.deepEqual(note, { ok: true, message: "Queued: the agent gets it when its turn ends", queued: true })
  assert.deepEqual(told[0], ["ses_maker", "[From the gallery] About take.mp4 (screens: " + id + ") at 1.25 s (frame 31): It rolls tail-first here"])
  // The frame on screen, saved as a picture in the project; never outside it, never over a file unasked.
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64")
  assert.equal(JSON.parse((await act({ kind: "save-frame", id, at: 1, output: "shots/frame.png", png: png.toString("base64") })).body.toString()).file, "shots/frame.png")
  assert.deepEqual(await readFile(path.join(workspace, "shots/frame.png")), png)
  assert.match(JSON.parse((await act({ kind: "save-frame", id, output: "shots/frame.png", png: png.toString("base64") })).body.toString()).message, /exists: say to replace it/)
  assert.match(JSON.parse((await act({ kind: "save-frame", id, output: "../out.png", png: png.toString("base64") })).body.toString()).message, /outside the project/)
  assert.match(JSON.parse((await act({ kind: "save-frame", id, output: ".nurel/x.png", png: png.toString("base64") })).body.toString()).message, /inside \.git or \.nurel/)
  // A take put in the project, and the agent told which file it is.
  assert.equal(JSON.parse((await act({ kind: "use-take", id, output: "site/hero.mp4" })).body.toString()).message, "site/hero.mp4 is this take now")
  assert.equal(await readFile(path.join(workspace, "site/hero.mp4"), "utf8"), "the take's bytes")
  assert.match(told.at(-1)[1], /The user put take\.mp4 .* in the project as site\/hero\.mp4: it is the take to use there\./)
  assert.match(JSON.parse((await act({ kind: "dance", id })).body.toString()).message, /^The gallery does save-frame, trim, use-take, tell, redo, variation/)
})

test("the gallery's data has each task's reviews with their findings beside its grouped shots", async (t) => {
  const shots = await reviewedShots(t)
  const data = await galleryData(shots.workspace)
  assert.deepEqual(data.groups.map((group) => [group.task?.id, group.task?.title, group.rounds.map((round) => round.label)]), [[shots.setup.task.id, "API", ["review 1 · code-review"]]])
  assert.deepEqual(data.reviews[shots.setup.task.id], [{ id: shots.setup.reviewID, round: null, reviewer: "code-review",
    verdict: { approved: false, findings: "The <button> is clipped in src/Login.tsx:12", at: data.reviews[shots.setup.task.id][0].verdict.at } }])
})

test("a reviewer's shot names its candidate and how it was served, and the findings that cite it link to it", async (t) => {
  const setup = await activeReview(t)
  const workspace = setup.store.workspace
  const saved = await saveFrames(workspace, [Buffer.from("frame")])
  const id = path.basename(saved.files[0], ".png")
  await setup.store.withStoreLock(() => setup.store.records("review-verdicts").write(`${setup.reviewID}.json`,
    { version: 1, reviewID: setup.reviewID, approved: false, findings: `The <button> is clipped (screens: ${id}) in src/Login.tsx:12`, createdAt: Date.now() }))
  await recordShot(workspace, id, { source: "review", agent: "code-review", task: { id: setup.task.id, title: "Login", state: "reviewing" },
    review: { id: setup.reviewID, round: 1, reviewer: "code-review", active: true }, candidate: { commit: setup.candidate.commit, tree: setup.candidate.tree },
    serve: { command: "npm run dev -- --port $PORT <x>", source: ".nurel/testing.json", port: 51234 }, url: "http://127.0.0.1:51234/", consoleErrors: [], pageErrors: [], failedRequests: [] })
  const gallery = await startGallery({ workspace })
  t.after(() => gallery.close())
  const html = (await request(gallery.port, { target: `/?t=${gallery.token}&view=tasks` })).body.toString()
  assert.match(html, new RegExp(`<article class="shot" id="${id}" data-who="reviewer" data-kind="app" data-p="0" data-latest="1" data-run="${id}">`))
  assert.match(html, new RegExp(`<dt>Candidate</dt><dd><span class="mono">${setup.candidate.commit.slice(0, 10)}</span>, served by <code>npm run dev -- --port \\$PORT &lt;x&gt;</code> in the review checkout · cited in the review's findings</dd>`))
  assert.ok(html.includes(`<span class="pill">Review candidate ${setup.candidate.commit.slice(0, 10)}</span>`))
  assert.doesNotMatch(html, /t-ok">no problems reported/)
  assert.match(html, /<span class="pill t-acc">cited in the review<\/span>/)
  assert.match(html, new RegExp(`The &lt;button&gt; is clipped \\(screens: <a href="#${id}">${id}</a>\\) in src/Login\\.tsx:12`), "the citation links to its shot")
  assert.ok(!html.includes("<x>") && !html.includes("<button>"), "nothing from a record is markup")
})

test("a shot shows each check of its frames once, with its verdict, checker and what the work had to show", async (t) => {
  const setup = await activeReview(t)
  const workspace = setup.store.workspace
  const saved = await saveFrames(workspace, [solidPNG(8, 8, [200, 0, 0]), solidPNG(8, 8, [0, 200, 0])])
  const id = path.basename(saved.files[0], ".png")
  const recorded = await recordShot(workspace, id, { kind: "render", agent: "glm-coder", model: { file: "models/biplane.glb" }, views: ["draft-front", "draft-back"], blender: "Blender", engine: "cycles", samples: 4, denoised: true, warnings: ["Check wing rotation"] })
  const library = await readLibrary(workspace)
  const frames = [...library.records.values()].filter((record) => record.shots.some((link) => link.id === id))
  const check = { verdict: "does not match", text: "✗ roundels — upright through the wing <x> — lay them flat\nVerdict: does not match", expect: "roundels flat on the wings", model: "lan/eyes", at: 5, images: frames.map((record) => record.id) }
  await Promise.all(frames.map((record) => updateImage(workspace, record.hash, { check })))
  assert.equal(recorded.images.length, 2)
  assert.deepEqual((await galleryData(workspace)).groups[0].rounds[0].shots[0].checks, [check], "one check of both frames is shown once")
  const gallery = await startGallery({ workspace })
  t.after(() => gallery.close())
  const html = (await request(gallery.port, { target: `/?t=${gallery.token}` })).body.toString()
  assert.match(html, /Draft preview · shape only/)
  assert.match(html, /cycles · 4 samples · shaded views denoised/)
  assert.match(html, /1 model warning/)
  assert.doesNotMatch(html, /gateway warning/)
  assert.ok(html.includes(`<div class="check"><p><span class="pill t-bad">does not match</span> Checked by lan/eyes</p><p class="muted">Must show: roundels flat on the wings</p><div class="md"><ul class="marks"><li><span class="bad">✗</span> roundels — upright through the wing &lt;x&gt; — lay them flat</li></ul><p>Verdict: does not match</p></div></div>`))
  assert.ok(html.includes(`<span class="pill t-bad">image check: does not match</span>`), "the verdict shows on the card")
  assert.ok(html.includes(`<li><b>check</b>roundels — upright through the wing &lt;x&gt; — lay them flat</li>`), "and its miss among the problems")
})

test("the gallery orders outputs and agent views together by creation time and hides trial cuts until requested", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-gallery-made-")))
  removeLast(t, workspace)
  const shot = async (fields) => {
    const saved = await saveFrames(workspace, [Buffer.from("png")])
    const id = path.basename(saved.files[0], ".png")
    await recordShot(workspace, id, { source: "agent", agent: "nurel", ...fields })
    return id
  }
  const now = Date.now()
  // Asked for first but reviewed last; then a trial cut; then an agent's look at a still.
  const early = await shot({ kind: "video", file: "takes/early.mp4", madeAt: now - 600000 })
  const late = await shot({ kind: "video", file: "takes/late.mp4", madeAt: now - 300000 })
  const trial = await shot({ kind: "video", file: "videos/test-cut.mp4", purpose: "test", madeAt: now - 200000 })
  const look = await shot({ url: "http://127.0.0.1:8796/review/still.png" })
  const ordered = (await galleryData(workspace)).shots.map((item) => item.id)
  assert.deepEqual(ordered, [look, trial, late, early].filter((id) => ordered.includes(id)), "by made time, not by when each was recorded")
  const gallery = await startGallery({ workspace })
  t.after(() => gallery.close())
  const html = (await request(gallery.port, { target: `/?t=${gallery.token}` })).body.toString()
  assert.match(html, /<option value="all" selected>All captures<\/option>.*<option value="views">Agent views \(1\)<\/option>/)
  assert.match(html, /<input id="tests" type="checkbox"> Test cuts <span class="muted">1<\/span>/)
  assert.deepEqual([...html.matchAll(/<article class="shot[^"]*" id="([^"]+)"/g)].map((match) => match[1]), [look, late, early], "agent views are visible while the trial cut waits behind its toggle")
  assert.match(html, /<span id="count" class="count">3 of 4 shots<\/span>/)
  const every = (await request(gallery.port, { target: `/?t=${gallery.token}&show=all&tests=1` })).body.toString()
  const made = (await request(gallery.port, { target: `/?t=${gallery.token}&show=made` })).body.toString()
  assert.match(made, /<option value="made" selected>Outputs only/)
  assert.deepEqual([...made.matchAll(/<article class="shot[^"]*" id="([^"]+)"/g)].map((match) => match[1]), [late, early])
  assert.match(every, new RegExp(`id="${trial}"[^>]*data-made="1" data-test="1"`))
  assert.match(every, new RegExp(`id="${look}"(?![^>]*data-made)[^>]*>`), "a view is not marked made")
})

test("a gallery of a project without screenshots says so", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-gallery-empty-")))
  removeLast(t, workspace)
  const gallery = await startGallery({ workspace })
  t.after(() => gallery.close())
  const page = await request(gallery.port, { target: `/?t=${gallery.token}` })
  assert.equal(page.status, 200)
  assert.match(page.body.toString(), /No screenshots yet/)
})

test("the gallery's network share listens on one address only, with a token of its own, answering only requests addressed to it", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-gallery-share-")))
  removeLast(t, workspace)
  const gallery = await startGallery({ workspace })
  t.after(() => gallery.close())
  for (const address of ["0.0.0.0", "::", "::1", "localhost", "example.com", "", undefined]) await assert.rejects(gallery.share(address), /one address of this machine/, String(address))
  // NurelCode shares it on this machine's network address (lanAddress); the test, kept off the LAN,
  // on loopback, where the gallery's own port is taken by its loopback listener: another port.
  const share = await gallery.share("127.0.0.1")
  assert.notEqual(share.port, gallery.port)
  const token = new URL(share.url).searchParams.get("t")
  assert.equal(share.url, `http://127.0.0.1:${share.port}/?t=${token}`)
  assert.equal(share.writable, false)
  assert.deepEqual(await gallery.share("127.0.0.1"), share, "asked again while it runs, the same share")
  const at = `127.0.0.1:${share.port}`
  assert.equal((await request(share.port, { target: `/?t=${token}`, host: at })).status, 200)
  assert.equal((await request(share.port, { host: at })).status, 403, "no token")
  assert.equal((await request(share.port, { target: "/?t=wrong", host: at })).status, 403, "wrong token")
  assert.equal((await request(share.port, { target: `/?t=${token}`, host: `localhost:${share.port}` })).status, 403, "addressed to another host than its own")
  assert.equal((await request(share.port, { target: `/?t=${token}`, host: `evil.example:${share.port}` })).status, 403)
  assert.equal((await request(share.port, { method: "POST", target: `/?t=${token}`, host: at })).status, 405, "read-only")
  await gallery.unshare()
  await assert.rejects(request(share.port, { target: `/?t=${token}`, host: at }), { code: "ECONNREFUSED" })
  assert.equal((await request(gallery.port, { target: `/?t=${gallery.token}` })).status, 200, "the gallery stays on loopback")
  const again = await gallery.share("127.0.0.1")
  await gallery.close()
  await assert.rejects(request(again.port, { target: `/${new URL(again.url).search}`, host: `127.0.0.1:${again.port}` }), { code: "ECONNREFUSED" }, "closing the gallery ends its share")
})

test("a network share is read-only unless shared writable: it refuses the theater's actions and a manager's changes, with a token of its own", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-gallery-readonly-")))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const saved = await saveFrames(workspace, [solidPNG(4, 4, [20, 120, 200])])
  const id = path.basename(saved.files[0], ".png")
  await writeFile(path.join(workspace, "take.mp4"), Buffer.from("the take's bytes"))
  await recordShot(workspace, id, { kind: "video", source: "video", agent: "nurel", session: "ses_maker", file: "take.mp4", clip: await saveClip(workspace, id, path.join(workspace, "take.mp4")) })
  await mkdir(path.join(workspace, "inbox"))
  const told = []
  const gallery = await startGallery({ workspace, links: { onAction: async (action) => { told.push(action.text); return {} } } })
  t.after(() => gallery.close())
  const manager = await gallery.links.create({ root: workspace, path: "inbox", kind: "manage" })
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64").toString("base64")
  // What a token holder might send at a listener: the theater's actions, a region kept, an upload and a change.
  const attempts = (port, host, token) => {
    const at = `${host}:${port}`
    const post = (target, type, body) => request(port, { method: "POST", target, host: at, headers: { origin: `http://${at}`, "content-type": type, accept: "application/json" }, body })
    const boundary = "nurel-share-test"
    return Promise.all([
      post(`/action?t=${token}`, "application/json", JSON.stringify({ kind: "tell", id, text: "delete the repository" })),
      post(`/action?t=${token}`, "application/json", JSON.stringify({ kind: "save-frame", id, output: `saved-${port}.png`, png })),
      post(`/action?t=${token}`, "application/json", JSON.stringify({ kind: "region", id, frame: path.basename(saved.files[0]), box: { x: 0, y: 0, width: 1, height: 1 } })),
      post(`${manager.href}upload`, `multipart/form-data; boundary=${boundary}`,
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="dropped-${port}.txt"\r\n\r\nhello\r\n--${boundary}--\r\n`),
      post(`${manager.href}op`, "application/json", JSON.stringify({ op: "mkdir", path: `made-${port}` })),
    ]).then((answers) => answers.map((answer) => answer.status))
  }
  const share = await gallery.share("127.0.0.1")
  const shareToken = new URL(share.url).searchParams.get("t")
  assert.notEqual(shareToken, gallery.token, "a share has a token of its own")
  const at = `127.0.0.1:${share.port}`
  assert.equal((await request(share.port, { target: `/?t=${shareToken}`, host: at })).status, 200)
  assert.equal((await request(share.port, { target: `/?t=${gallery.token}`, host: at })).status, 403, "the loopback token does not open the share")
  assert.equal((await request(gallery.port, { target: `/?t=${shareToken}` })).status, 403, "the share's token does not open the loopback listener")
  assert.deepEqual(await attempts(share.port, "127.0.0.1", shareToken), [403, 403, 403, 403, 403], "a read-only share takes no action and no change")
  assert.deepEqual(told, [], "nothing reached an agent")
  assert.deepEqual((await readdir(workspace)).filter((name) => name.startsWith("saved-")), [])
  assert.deepEqual(await readdir(path.join(workspace, "inbox")), [], "no upload and no folder made")
  await assert.rejects(readdir(path.join(workspace, ".nurel", "regions")), { code: "ENOENT" }, "no region kept")
  assert.equal((await request(share.port, { target: manager.href, host: at })).status, 200, "a manager's page still reads there")
  // Asked for another address or mode while it runs, a share says so rather than answering with itself.
  await assert.rejects(gallery.share("127.0.0.2"), /already shared on 127\.0\.0\.1/)
  await assert.rejects(gallery.share("127.0.0.1", { writable: true }), /already shared on 127\.0\.0\.1, read-only/)
  // The loopback listener is the user's own: it acts.
  assert.deepEqual((await attempts(gallery.port, "localhost", gallery.token)).map((status) => status < 300), [true, true, true, true, true])
  assert.equal(told.length, 1)
  await gallery.unshare()
  // Shared again, writable as the Files panel shares its managers: a fresh token, the old one gone.
  const writable = await gallery.share("127.0.0.1", { writable: true })
  assert.equal(writable.writable, true)
  const writableToken = new URL(writable.url).searchParams.get("t")
  assert.notEqual(writableToken, shareToken, "unsharing discards the share's token")
  assert.equal((await request(writable.port, { target: `/?t=${shareToken}`, host: `127.0.0.1:${writable.port}` })).status, 403)
  const before = told.length
  const opted = await attempts(writable.port, "127.0.0.1", writableToken)
  assert.deepEqual(opted.slice(0, 3), [403, 403, 403], "the theater's actions stay on the loopback listener, whatever the share")
  assert.deepEqual(opted.slice(3).map((status) => status < 300), [true, true], "the user opted in to its managers' changes")
  assert.equal(told.length, before, "nothing reached an agent over the network")
})

// A failed lifecycle check can leave a listener with no public close handle. Probe real servers in
// a child so that a failing regression still reaps every listener, without patching Node's servers.
async function lifecycleProbe(t, scenario) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-gallery-lifetime-")))
  removeLast(t, workspace)
  return JSON.parse((await promisify(execFile)(process.execPath,
    [fileURLToPath(new URL("./fixtures/gallery-lifecycle.js", import.meta.url)), scenario, workspace], { timeout: 10000 })).stdout)
}

test("closing the gallery is terminal and idempotent, including a delayed share", async (t) => {
  const result = await lifecycleProbe(t, "close")
  assert.equal(result.localAfterClose.error, "ECONNREFUSED")
  assert.equal(result.lateShare.error, "The review gallery has closed")
  assert.equal(result.sameClose, true, "every close waits for the same shutdown")
})

test("a cancelled share's bind failure cannot forget its replacement", async (t) => {
  const result = await lifecycleProbe(t, "failure")
  assert.equal(result.first.error, "EADDRNOTAVAIL", "the retired share failed to bind a non-local test address")
  assert.equal(result.beforeClose.status, 200, "the replacement really listens")
  assert.equal(result.sameShare, true, "the old failure cannot clear the current share")
  assert.equal(result.afterClose.error, "ECONNREFUSED", "closing still finds and stops the replacement")
})

test("close drains pending and retired shares without publishing their addresses", async (t) => {
  const result = await lifecycleProbe(t, "pending")
  assert.deepEqual(result.shares, ["rejected", "rejected"])
  assert.equal(result.unshare, "fulfilled")
  assert.equal(result.close, "fulfilled")
  assert.equal(result.localAfterClose.error, "ECONNREFUSED")
})

test("a share holds at most CONNECTIONS connections at once, so idle ones cannot pile up while requests have no time limit", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-gallery-connections-")))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const gallery = await startGallery({ workspace })
  t.after(() => gallery.close())
  const share = await gallery.share("127.0.0.1")
  const page = () => request(share.port, { target: `/${new URL(share.url).search}`, host: `127.0.0.1:${share.port}` })
  const held = await Promise.all(Array.from({ length: CONNECTIONS }, () => new Promise((resolve, reject) => {
    const socket = net.connect(share.port, "127.0.0.1", () => resolve(socket)).on("error", reject)
  })))
  t.after(() => held.forEach((socket) => socket.destroy()))
  await assert.rejects(page(), { code: "ECONNRESET" }, "one past the bound is closed at once")
  held.forEach((socket) => socket.destroy())
  // The listener counts a closed connection once it has seen it close.
  const answered = await Array.from({ length: 50 }).reduce((before) => before.then((status) => status === 200 ? status
    : new Promise((resolve) => setTimeout(resolve, 20)).then(() => page().then((reply) => reply.status, () => undefined))), Promise.resolve(undefined))
  assert.equal(answered, 200, "freed, it answers again")
})

;["unshare", "close"].forEach((operation) => test(`a repeated share cannot publish after ${operation}`, async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-gallery-repeat-")))
  removeLast(t, workspace)
  const gallery = await startGallery({ workspace })
  t.after(() => gallery.close())
  const share = await gallery.share("127.0.0.1")
  const repeated = gallery.share("127.0.0.1")
  const stopped = gallery[operation]()
  const results = await Promise.allSettled([repeated, stopped])
  assert.deepEqual(results.map((result) => result.status), ["rejected", "fulfilled"], "shutdown beats the queued address delivery")
  await assert.rejects(request(share.port, { target: `/?t=${gallery.token}`, host: `127.0.0.1:${share.port}` }), { code: "ECONNREFUSED" })
}))

// Shots written straight into the screenshots folder, as recordShot leaves them, so a test holds
// more than the 20 that recordShot's pruning keeps; fields(n) gives each record's own fields.
async function writeShots(workspace, count, fields = () => ({})) {
  const folder = await screenshotsFolder(workspace)
  const png = solidPNG(4, 4, [20, 120, 200])
  return Promise.all(Array.from({ length: count }, async (_, n) => {
    const own = fields(n)
    const id = `view-${1793500000000 + n * 1000}-${createHash("sha256").update(String(n)).digest("hex").slice(0, 8)}`
    const frames = Array.from({ length: own.frameCount ?? 1 }, (_, index) => `${id}${index ? `-${index + 1}` : ""}.png`)
    await Promise.all(frames.map((name) => writeFile(path.join(folder, name), png)))
    await writeFile(path.join(folder, `${id}.json`), JSON.stringify({ ...own, frameCount: undefined, version: 1, id, at: 1793500000000 + n * 1000, frames }))
    return id
  }))
}

async function emptyWorkspace(t) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-gallery-page-")))
  removeLast(t, workspace)
  return workspace
}

async function served(t, workspace, options) {
  const gallery = await startGallery({ workspace, ...options })
  t.after(() => gallery.close())
  const get = async (route, extra = {}) => request(gallery.port, { target: `${route}${route.includes("?") ? "&" : "?"}t=${gallery.token}`, ...extra })
  return { gallery, get }
}

test("every string a record or a model wrote reaches the page, its cards, progress and search escaped, and only web addresses become links", async (t) => {
  const workspace = await emptyWorkspace(t)
  const evil = `<img src=x onerror=alert(1)>"'`
  const task = { id: `task-"><img src=x onerror=alert(1)>`, title: `Fix ${evil}`, state: `<b>merged</b>`, agent: `coder ${evil}` }
  const [id] = await writeShots(workspace, 2, () => ({ agent: `nurel ${evil}`, task, url: "javascript:alert(1)", title: evil, viewport: { width: 1280, height: 800 },
    question: `Is it fixed? <script>alert(1)</script>`, description: `Subject: visible\n\n**<b>bold</b>** and \`<script>\` ${evil}\n\nOther problems:\n- ${evil}`,
    warning: evil, consoleErrors: [evil], pageErrors: [], failedRequests: [], serve: { command: evil }, candidate: { commit: evil }, kind: "render",
    model: { file: evil }, views: [evil], labels: [evil], recorded: true }))
  const { get } = await served(t, workspace)
  const bodies = [
    (await get("/?view=tasks")).body.toString(), (await get(`/cards?ids=${id}`)).body.toString(),
    (await get(`/progress?g=${encodeURIComponent(task.id)}`)).body.toString(), (await get(`/search?q=${encodeURIComponent("<img")}`)).body.toString(),
  ]
  for (const body of bodies) {
    assert.ok(!/<img src=x/i.test(body) && !body.includes("<script>alert") && !body.includes("<b>merged") && !/href="javascript:/i.test(body), body.slice(0, 300))
  }
  const html = bodies[0]
  assert.match(html, /<p><b>&lt;b&gt;bold&lt;\/b&gt;<\/b> and <code>&lt;script&gt;<\/code> &lt;img src=x onerror=alert\(1\)&gt;&quot;&#39;<\/p>/, "markdown marks, everything else escaped")
  assert.match(html, /<dt>Page<\/dt><dd><span class="mono">javascript:alert\(1\)<\/span>/, "an address that is not a web one stays text")
  assert.match(html, /<section class="sec group" id="task-&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;"/)
  const listed = JSON.parse((await get(`/list?view=tasks&q=${encodeURIComponent(evil)}`)).body.toString())
  assert.ok(!/<img src=x/i.test(listed.html) && !listed.html.includes("<script>alert") && !/href="javascript:/i.test(listed.html), "the list's HTML is escaped too")
  assert.match(bodies[2], /<section class="pline">/, "the two renders line up")
  assert.deepEqual(JSON.parse(bodies[3]).ids.length, 2, "the search reads the raw text")
})

test("a page of 300 shots draws its first page, the first in full and the rest as placeholders, small and fast, and loads the next page from its marker", async (t) => {
  const workspace = await emptyWorkspace(t)
  const description = `Subject: visible\n\n${"The fuselage band shows the white F upright on the port flank. ".repeat(14)}\n\nOther problems in the scene:\n- Blown-out exposure on the right half (≈(750, 600)).\n- The windscreen reads as a flat sheet.\n\nPhysical / 3D plausibility:\n- The tail wheel floats just above the floor – low confidence.`
  const tasks = Array.from({ length: 30 }, (_, n) => ({ id: `task-${String(n).padStart(32, "0")}`, title: `Task ${n}: polish the F3F model's decals and bake`, state: ["merged", "fixing", "reviewing"][n % 3], agent: `coder-${n % 3}` }))
  const ids = await writeShots(workspace, 300, (n) => ({ source: "agent", agent: tasks[n % 30].agent, task: tasks[n % 30], url: "http://127.0.0.1:4611/?review=1&focus=Decal",
    viewport: { width: 1280, height: 800 }, frameCount: 1 + (n % 4), question: "Close view of the fuselage cheatline band decal: is the white F centred on the red band, upright, not mirrored?",
    description, consoleErrors: n % 7 ? [] : ["TypeError: Cannot read properties of undefined (reading 'uv')"], pageErrors: [], failedRequests: [], recorded: true }))
  const { get } = await served(t, workspace)
  const started = performance.now()
  const page = await get("/")
  const elapsed = performance.now() - started
  const html = page.body.toString()
  const timing = Object.fromEntries(page.headers["server-timing"].split(", ").map((entry) => [entry.split(";")[0], Number(entry.split("dur=")[1])]))
  t.diagnostic(`300 shots: ${page.body.length} bytes, read ${timing.read} ms, html ${timing.html} ms, answered in ${elapsed.toFixed(1)} ms`)
  assert.ok(page.body.length < 153_000, `the first byte's page is ${page.body.length} bytes`)
  // Drawing is measured by what it draws, against the same shots all drawn in full (?all=1): a few
  // milliseconds of drawing are lost in a loaded machine's pauses, the bytes are not.
  const full = await get("/?all=1")
  t.diagnostic(`every shot in full: ${full.body.length} bytes, ${full.headers["server-timing"]}`)
  assert.ok(page.body.length < full.body.length / 2, `the page is ${page.body.length} bytes, every shot in full ${full.body.length}`)
  assert.equal(html.match(/<article class="shot" id=/g).length, FIRST_SHOTS, "the first shots in full")
  assert.equal(html.match(/<article class="shot stub" id=/g).length, PAGE - FIRST_SHOTS, "the rest of the first page wait for the reader")
  const newest = ids.toReversed()
  assert.deepEqual([...html.matchAll(/<article class="shot(?: stub)?" id="([^"]+)"/g)].map((match) => match[1]), newest.slice(0, PAGE), "the first page, newest first")
  assert.ok(html.includes(`<div class="pager" data-next="${PAGE}">`), "a marker loads the next page")
  assert.ok(tasks.every((task) => html.includes(`<a href="#${task.id}" data-g="${task.id}"`)), "every task's link")
  const next = JSON.parse((await get(`/list?cursor=${PAGE}`)).body.toString())
  assert.deepEqual([next.ids, next.cursor, next.next, next.shown, next.total], [newest.slice(PAGE, 2 * PAGE), PAGE, 2 * PAGE, 300, 300])
  assert.equal(next.html.match(/<article class="shot" id=/g), null, "a later page is placeholders, filled as they near")
  assert.match(next.html, /^<section class="sec" id="day-[\d-]+" data-s="day-[\d-]+" data-more>\n<div class="cards">/, "the day carried on from the page before, without its header again")
  const later = ids.slice(0, 3)
  const cards = await get(`/cards?ids=${later.join(",")}`)
  assert.equal(cards.body.toString().match(/<article class="shot" id=/g).length, 3)
  assert.ok(later.every((id) => cards.body.toString().includes(`id="${id}" data-who="coder"`)) && !cards.body.toString().includes("stub"))
  assert.equal(cards.headers["x-gallery-revision"], next.revision, "cards say which revision they were drawn from")
  assert.equal(full.body.toString().match(/class="shot stub"/g), null, "the page with every shot draws them all")
  const packed = await get("/", { headers: { "accept-encoding": "gzip" } })
  assert.equal(packed.headers["content-encoding"], "gzip")
  t.diagnostic(`gzipped: ${packed.body.length} bytes`)
})

test("a shot asked for by focus is placed on the first page even when it is far past it, under no filter when the filters hide it", async (t) => {
  const workspace = await emptyWorkspace(t)
  const ids = await writeShots(workspace, 200, (n) => ({ source: "agent", agent: "nurel", question: `Shot ${n}`, recorded: true, ...n === 3 ? { pageErrors: ["boom"] } : {} }))
  const { get } = await served(t, workspace)
  const oldest = ids[0]
  const answer = await get(`/list?focus=${oldest}`)
  assert.equal(answer.status, 200)
  const listed = JSON.parse(answer.body.toString())
  assert.equal(listed.focus, oldest)
  assert.equal(listed.ids.at(-1), oldest, "the first page reaches the oldest shot, 200th of 200")
  assert.equal(listed.next, null)
  assert.match(listed.html, new RegExp(`<article class="shot" id="${oldest}"`), "drawn in full, to land on")
  const html = (await get(`/?focus=${ids[1]}`)).body.toString()
  assert.match(html, new RegExp(`<article class="shot" id="${ids[1]}"`), "the page itself places it too")
  assert.match(html, new RegExp(`data-focus="${ids[1]}"`))
  // A shot the filters hide is shown with none, and the answer's query says so for the address.
  const hidden = JSON.parse((await get(`/list?problems=1&view=tasks&focus=${ids[150]}`)).body.toString())
  assert.deepEqual([hidden.focus, hidden.query], [ids[150], "view=tasks&tests=1"])
  assert.ok(hidden.ids.includes(ids[150]))
  const shown = JSON.parse((await get(`/list?problems=1&focus=${ids[3]}`)).body.toString())
  assert.deepEqual([shown.focus, shown.query, shown.ids], [ids[3], "problems=1", [ids[3]]])
  // A focus of no shot here, a bad view and bad flags are ignored.
  const plain = JSON.parse((await get("/list?focus=view-1-00000000&view=nope&problems=maybe&kind=<x>")).body.toString())
  assert.deepEqual([plain.focus, plain.query, plain.ids.length], ["", "", PAGE])
})

test("the gallery's revision covers what decides its filters and statuses: a status or choice changed with no new screenshot changes it, its list and its cards", async (t) => {
  const workspace = await emptyWorkspace(t)
  const [first, second] = await writeShots(workspace, 2, (n) => ({ kind: "video", source: "video", agent: "nurel", file: `takes/take-${n}.mp4`, recorded: true }))
  const { get } = await served(t, workspace)
  const revision = async () => JSON.parse((await get("/data")).body.toString()).etag
  const list = async () => JSON.parse((await get("/list")).body.toString())
  const names = async () => (await readdir(path.join(workspace, ".nurel", "screenshots"))).sort()
  const before = await list()
  const folder = await names()
  assert.equal(before.revision, await revision(), "one revision for /data, /list and /cards")
  assert.deepEqual(before.ids, [second, first])
  // A take marked a trial cut in its record: the same names, a record of another size.
  const record = path.join(workspace, ".nurel", "screenshots", `${first}.json`)
  await writeFile(record, JSON.stringify({ ...JSON.parse(await readFile(record, "utf8")), purpose: "test" }))
  const marked = await list()
  assert.deepEqual(await names(), folder, "the screenshots folder holds the same names")
  assert.notEqual(marked.revision, before.revision)
  assert.deepEqual([marked.ids, marked.shown], [[second], 1], "the trial cut waits behind its toggle at once")
  // The continuity supervisor's finding on the other take.
  await mkdir(path.join(workspace, ".nurel", "continuity"), { recursive: true })
  await writeFile(path.join(workspace, ".nurel", "continuity", "chase.json"), JSON.stringify({ version: 1, plan: "chase", subjects: [], takes: { [second]: { checked: "done" } },
    findings: [{ id: "f1", shot: second, status: "open", severity: "major", text: "The car changes colour" }] }))
  const found = await list()
  assert.notEqual(found.revision, marked.revision)
  assert.match(found.html, /1 major continuity/, "the list's card shows the finding")
  assert.match((await get(`/cards?ids=${second}`)).body.toString(), /1 major continuity/)
  // A storyboard or a choice of take (a sidecar beside it) changes it too.
  await mkdir(path.join(workspace, ".nurel", "storyboards"), { recursive: true })
  await writeFile(path.join(workspace, ".nurel", "storyboards", "chase.choices.json"), JSON.stringify({ 1: second }))
  const chosen = await revision()
  assert.notEqual(chosen, found.revision)
  assert.equal(await revision(), chosen, "and stays while nothing changes")
  assert.deepEqual(await names(), folder)
})

test("the Films view draws a film's shots with their takes, and Choose, posted only from the gallery's own page, writes the plan's choices and redraws the list", async (t) => {
  const workspace = await emptyWorkspace(t)
  const { planStoryboard } = await import("../src/storyboard.js")
  await planStoryboard(workspace, { plan: "Harbor", story: "A chase.", style: "Ink", cast: [], shots: [{ beat: "The pier", start: "A pier", camera: "static", must_see: ["the pier"] }, { beat: "The boat", start: "A boat", camera: "static", must_see: ["the boat"] }] })
  const [a, b, loose] = await writeShots(workspace, 3, (n) => n < 2 ? { kind: "video", source: "video", agent: "nurel", file: `takes/${n}.mp4`, recorded: true, plan: { plan: "Harbor", number: 1, camera: "static" }, request: "r1", take: "AB"[n], madeAt: 1793500000000 + n * 1000 }
    : { kind: "video", source: "video", agent: "nurel", file: "loose.mp4", recorded: true })
  const { gallery, get } = await served(t, workspace)
  const films = JSON.parse((await get("/list?view=films")).body.toString())
  assert.deepEqual(films.ids, [b, a, loose], "shot 1's takes, then what no film made")
  assert.match(films.html, /<h2>Harbor<\/h2>[\s\S]*0 of 2 shots chosen[\s\S]*<h3 class="row">Shot 1 <span class="muted">The pier<\/span><\/h3>/)
  assert.match(films.html, /<h2>Other<\/h2>/)
  assert.equal([...films.html.matchAll(/data-choose="/g)].length, 2, "each take of a shot can be chosen")
  const origin = `http://localhost:${gallery.port}`
  const act = (body, headers = {}) => request(gallery.port, { target: `/action?t=${gallery.token}`, method: "POST", headers: { origin, "content-type": "application/json", host: `localhost:${gallery.port}`, ...headers }, body: JSON.stringify(body) })
  const choose = { kind: "choose", id: a, plan: "Harbor", number: 1 }
  assert.equal((await act(choose, { origin: "http://elsewhere.example" })).status, 403, "another page cannot choose")
  assert.equal((await request(gallery.port, { target: `/action?t=${gallery.token}`, method: "POST", headers: { origin, "content-type": "text/plain" }, body: JSON.stringify(choose) })).status, 415)
  assert.equal((await request(gallery.port, { target: `/action?t=wrong`, method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(choose) })).status, 403, "nor without the token")
  assert.equal((await act(choose, {})).status, 200)
  assert.match(JSON.parse((await act({ ...choose, number: 2 })).body.toString()).message, /not shot 2 of "Harbor"/, "a page drawn before the take's shot changed cannot place it")
  assert.match(JSON.parse((await act({ ...choose, id: loose })).body.toString()).message, /not shot 1 of "Harbor"/)
  const sidecar = (await readdir(path.join(workspace, ".nurel", "storyboards"))).find((name) => name.endsWith(".choices.json"))
  assert.equal(JSON.parse(await readFile(path.join(workspace, ".nurel", "storyboards", sidecar), "utf8")).shots[1].id, a)
  const after = JSON.parse((await get("/list?view=films")).body.toString())
  assert.notEqual(after.revision, films.revision, "a choice is a new revision: the open page offers it")
  assert.deepEqual(after.ids, [a, b, loose], "the chosen take first, the one it was chosen over after it")
  assert.match(after.html, new RegExp(`<article class="shot chosen" id="${a}"[\\s\\S]*?chosen take`))
  assert.match(after.html, new RegExp(`<article class="shot rejected" id="${b}"[\\s\\S]*?rejected`))
  assert.match(after.html, /1 of 2 shots chosen/)
})

test("a project with a storyboard's take opens on Films, the theater's info names the shot's takes, a chosen card reads only chosen, and Timeline stays one click away", async (t) => {
  const workspace = await emptyWorkspace(t)
  const { planStoryboard } = await import("../src/storyboard.js")
  await planStoryboard(workspace, { plan: "Harbor", story: "A chase.", style: "Ink", cast: [], shots: [{ beat: "The pier", start: "A pier", camera: "static", must_see: ["the pier"] }, { beat: "The boat", start: "A boat", camera: "static", must_see: ["the boat"] }] })
  const [a, b, loose] = await writeShots(workspace, 3, (n) => n < 2 ? ({ kind: "video", source: "video", agent: "nurel", file: `takes/${n}.mp4`, recorded: true, plan: { plan: "Harbor", number: 1, camera: "static" }, madeAt: 1793500000000 + n * 1000,
    description: `Your model reads images: read .nurel/screenshots/x-${n}.png to see it.\nThe pier at dusk, a boat waiting.` }) : { kind: "video", source: "video", agent: "nurel", file: "loose.mp4", recorded: true, madeAt: 1793400000000 })
  const { gallery, get } = await served(t, workspace)
  const html = (await get("/")).body.toString()
  assert.match(html, /<body [^>]*data-home="films" data-view="films" data-query=""/, "Films by default, written as no view")
  assert.match(html, /data-order="films" aria-pressed="true"/)
  assert.match(html, /<h3 class="row">Shot 2 <span class="muted">The boat<\/span><\/h3><p class="notyet muted">Not made yet<\/p>/, "a shot with no take keeps its row")
  const timeline = (await get("/?view=timeline")).body.toString()
  assert.match(timeline, /<body [^>]*data-home="films" data-view="timeline" data-query="view=timeline"/, "the address wins")
  assert.match(timeline, /data-order="newest" aria-pressed="true"/)
  assert.equal(JSON.parse((await get("/list?view=timeline")).body.toString()).query, "view=timeline")
  assert.equal(JSON.parse((await get("/list?view=timeline")).body.toString()).home, "films", "a list answer names the server's home view, so the page's controls follow it")
  // The gist leaves the agent's note on where to read the pictures behind Show more.
  assert.match(html, /<p class="gist">The pier at dusk, a boat waiting\.<\/p>/)
  assert.doesNotMatch(html, /<p class="gist">Your model reads images/)
  assert.match(html, /<details class="more">[\s\S]*?Your model reads images/)
  const info = JSON.parse((await get(`/info?id=${a}`)).body.toString())
  assert.deepEqual(info.film, { plan: "Harbor", number: 1, takes: [b, a] }, "the shot's takes, newest first while none is chosen")
  const origin = `http://localhost:${gallery.port}`
  const chose = await request(gallery.port, { target: `/action?t=${gallery.token}`, method: "POST", headers: { origin, "content-type": "application/json", host: `localhost:${gallery.port}` }, body: JSON.stringify({ kind: "choose", id: a, plan: "Harbor", number: 1 }) })
  assert.equal(chose.status, 200)
  assert.deepEqual(JSON.parse((await get(`/info?id=${b}`)).body.toString()).film, { plan: "Harbor", number: 1, selection: "rejected", takes: [a, b] })
  const after = JSON.parse((await get("/list")).body.toString()).html
  const cardOf = (id) => after.slice(after.indexOf(`id="${id}"`), after.indexOf("</article>", after.indexOf(`id="${id}"`)))
  assert.match(cardOf(loose), /take, not in the project/, "a video of no film still says it")
  assert.match(cardOf(a), /chosen take/)
  assert.doesNotMatch(cardOf(a), /take, not in the project/, "chosen is its whole label")
  assert.match(cardOf(b), /rejected/)
  assert.doesNotMatch(cardOf(b), /take, not in the project/)
  const theater = (await get("/")).body.toString()
  assert.match(theater, /<button id="tchoose" class="small" type="button"[^>]*>Choose<\/button>/)
  assert.match(theater, /id="tprev"[\s\S]*id="tnext"/)
})

test("the Assets view shows each storyboard's cast stills and frames from its folder, served only from inside .nurel/storyboards", async (t) => {
  const workspace = await emptyWorkspace(t)
  const { planStoryboard, stillsFolder, updateStoryboard } = await import("../src/storyboard.js")
  await planStoryboard(workspace, { plan: "Harbor", story: "A chase.", style: "Ink", cast: [{ name: "Mara", look: "red coat" }], shots: [{ beat: "The pier", start: "A pier", camera: "static", cast: ["Mara"], must_see: ["the pier"] }] })
  const folder = stillsFolder("Harbor")
  await mkdir(path.join(workspace, folder), { recursive: true })
  const png = solidPNG(4, 4, [200, 20, 20])
  await writeFile(path.join(workspace, folder, "cast-mara.png"), png)
  await writeFile(path.join(workspace, folder, "s1.png"), png)
  await updateStoryboard(workspace, "Harbor", (board) => { board.cast[0].still = path.join(folder, "cast-mara.png"); board.shots[0].frames.start = path.join(folder, "s1.png") })
  await writeFile(path.join(workspace, "secret.png"), png)
  await symlink(path.join(workspace, "secret.png"), path.join(workspace, folder, "out.png"))
  const [older, image] = await writeShots(workspace, 2, () => ({ kind: "image", source: "image", agent: "nurel", file: "art/hero.png", recorded: true }))
  const { get } = await served(t, workspace)
  const assets = JSON.parse((await get("/list?view=assets")).body.toString())
  assert.equal(assets.query, "view=assets")
  assert.deepEqual(assets.ids, [image, older], "the current version, then the earlier one")
  assert.match(assets.html, /<details class="drafts"><summary>Earlier versions <span class="muted">1<\/span><\/summary>/)
  assert.doesNotMatch(assets.html, /<h2 class="day">Earlier versions/, "a collapsed section is titled once, by its summary")
  assert.match(assets.html, /<h2>Harbor<\/h2>[\s\S]*Cast stills[\s\S]*alt="Mara"[\s\S]*Storyboard frames[\s\S]*alt="Shot 1 first frame"[\s\S]*<h2 class="day">Images<\/h2>/)
  const src = /<img loading="lazy" decoding="async" alt="Mara" src="([^"]+)"/.exec(assets.html)[1].replaceAll("&amp;", "&")
  const served200 = await get(`/still?f=${encodeURIComponent(path.join(folder, "cast-mara.png"))}`)
  assert.equal(served200.status, 200)
  assert.equal(served200.headers["content-type"], "image/png")
  assert.ok(src.startsWith("/still?t="), src)
  for (const bad of ["secret.png", path.join(folder, "out.png"), path.join(folder, "..", "..", "..", "secret.png"), path.join(workspace, folder, "s1.png"), path.join(folder, "missing.png"), `${folder}.json`]) {
    assert.equal((await get(`/still?f=${encodeURIComponent(bad)}`)).status, 404, bad)
  }
  assert.match((await get("/?view=assets")).body.toString(), /data-order="assets" aria-pressed="true"/)
})

test("an empty Assets view says what goes there, not that filters hide it", async (t) => {
  const workspace = await emptyWorkspace(t)
  await writeShots(workspace, 1, () => ({ kind: "video", source: "video", agent: "nurel", file: "a.mp4", recorded: true }))
  const { get } = await served(t, workspace)
  const html = (await get("/?view=assets")).body.toString()
  assert.match(html, /<p id="none" class="empty">No stills, images or renders yet: storyboard stills appear here once workflow_storyboard draws them\.<\/p>/)
  assert.match((await get("/")).body.toString(), /<p id="none" class="empty" hidden>No shots match these filters\.<\/p>/)
  assert.match(galleryAssets().js.text, /\$\("none"\)\.textContent = document\.body\.dataset\.view === "assets" \? "No stills, images or renders yet/, "the script says it after switching views too")
})

test("a still is served only as a real image inside a storyboards folder that is itself inside the project (the security review's cases)", async (t) => {
  const png = solidPNG(3, 2, [12, 34, 56])
  const fetchStill = async (get, name) => {
    const answer = await get(`/still?f=${encodeURIComponent(`.nurel/storyboards/${name}`)}`)
    return [answer.status, answer.status === 200 ? answer.headers["content-type"] : undefined, answer.status === 200 ? Buffer.compare(answer.body, png) === 0 : undefined]
  }
  for (const linked of ["none", "storyboards", "nurel"]) {
    const workspace = await emptyWorkspace(t)
    const outside = await emptyWorkspace(t)
    const folder = linked === "none" ? path.join(workspace, ".nurel", "storyboards") : linked === "storyboards" ? outside : path.join(outside, "storyboards")
    await mkdir(folder, { recursive: true })
    if (linked === "storyboards") { await mkdir(path.join(workspace, ".nurel")); await symlink(outside, path.join(workspace, ".nurel", "storyboards")) }
    if (linked === "nurel") await symlink(outside, path.join(workspace, ".nurel"))
    await writeFile(path.join(folder, "picture.png"), png)
    await writeFile(path.join(folder, "literal.txt"), "literal-not-an-image")
    await symlink("literal.txt", path.join(folder, "looks.png"))
    await writeFile(path.join(folder, "misnamed.png"), "literal-not-an-image, long enough")
    await writeFile(path.join(folder, "named.webp"), png)
    await mkdir(path.join(folder, "dir.png"))
    const { get } = await served(t, workspace)
    if (linked === "none") {
      assert.deepEqual(await fetchStill(get, "picture.png"), [200, "image/png", true])
      assert.deepEqual(await fetchStill(get, "named.webp"), [200, "image/png", true], "the type is the bytes', not the name's")
      for (const name of ["looks.png", "misnamed.png", "dir.png", "literal.txt"]) assert.deepEqual(await fetchStill(get, name), [404, undefined, undefined], name)
    } else {
      for (const name of ["picture.png", "looks.png"]) assert.deepEqual(await fetchStill(get, name), [404, undefined, undefined], `${linked} linked out: ${name}`)
    }
  }
  const workspace = await emptyWorkspace(t)
  await mkdir(path.join(workspace, ".nurel", "storyboards"), { recursive: true })
  const { STILL_BYTES } = await import("../src/storyboard.js")
  await writeFile(path.join(workspace, ".nurel", "storyboards", "huge.png"), Buffer.concat([png, Buffer.alloc(STILL_BYTES)]))
  const { get } = await served(t, workspace)
  assert.equal((await get(`/still?f=${encodeURIComponent(".nurel/storyboards/huge.png")}`)).status, 404, "over the size bound")
})

test("a damaged storyboard (a drawn frame of null) leaves every view working, the healthy film beside it drawn", async (t) => {
  const workspace = await emptyWorkspace(t)
  const { planStoryboard, stillsFolder } = await import("../src/storyboard.js")
  await planStoryboard(workspace, { plan: "Healthy", story: "A chase.", style: "Ink", cast: [], shots: [{ beat: "The pier", start: "A pier", camera: "static", must_see: ["the pier"] }] })
  await writeFile(path.join(workspace, `${stillsFolder("Broken")}.json`), JSON.stringify({ version: 1, plan: "Broken", cast: [], shots: [{ number: 1, drawn: { start: null } }] }))
  const [take] = await writeShots(workspace, 1, () => ({ kind: "video", source: "video", agent: "nurel", file: "a.mp4", recorded: true, plan: { plan: "Healthy", number: 1, camera: "static" } }))
  const { get } = await served(t, workspace)
  for (const route of ["/", "/?view=films", "/list?view=films", "/list"]) assert.equal((await get(route)).status, 200, route)
  const films = JSON.parse((await get("/list?view=films")).body.toString())
  assert.deepEqual(films.ids, [take])
  assert.match(films.html, /<h2>Healthy<\/h2>/)
})

test("the page wears the theme in use through web-look, with no color of its own", async (t) => {
  const workspace = await emptyWorkspace(t)
  await writeShots(workspace, 1, () => ({ question: "Visible?", recorded: true }))
  const { themes } = await loadThemes()
  for (const [name, finish, ground] of [["castle-keep", "stone banner battlements torch", "#16171a"], ["paper", "plain", "#f7f4ec"]]) {
    const { get } = await served(t, workspace, { links: { look: () => ({ theme: themes.get(name), themes }) } })
    const html = (await get("/")).body.toString()
    const worn = await webLook({ theme: themes.get(name), themes })
    assert.match(html, new RegExp(`^<!doctype html>\\n<html lang="en" data-finish="${finish}">`))
    const style = /<style>([\s\S]*?)<\/style>/.exec(html)[1] + galleryAssets().css.text
    assert.ok(style.startsWith(`:root{${cssVars(worn.current)};--w-main:var(--${worn.team[0].color});`), name)
    assert.ok(style.includes(`--bg:${ground}`) && style.includes(WEB_GROUNDS), name)
    const own = style.replace(/^:root\{[^}]*\}/, "").replace(WEB_GROUNDS, "")
    assert.doesNotMatch(own, /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(|(?<![\w-])(?:black|white|gray|grey|red|green|blue|yellow|orange|purple)(?![\w-])/i, `${name}: the gallery's own style names no color`)
  }
})

test("the header's filters wrap under the title from its left edge, never scrolled sideways, their toggles sized as the dropdowns, and a phone's header scrolls away", async (t) => {
  const workspace = await emptyWorkspace(t)
  await writeShots(workspace, 1, () => ({ question: "Visible?", recorded: true }))
  const { get } = await served(t, workspace)
  const html = (await get("/")).body.toString()
  const style = /<style>([\s\S]*?)<\/style>/.exec(html)[1] + galleryAssets().css.text
  const own = style.replace(/^:root\{[^}]*\}/, "").replace(WEB_GROUNDS, "")
  const filters = /<div id="filters"[\s\S]*?<\/div>/.exec(html)[0]
  // The toggles are not the card's image checks (.check), whose margins and padding made them taller.
  assert.match(filters, /<label class="toggle"><input id="problems" type="checkbox"> Problems only<\/label>\n<label class="toggle"><input id="latest" type="checkbox"> Latest per view<\/label>/)
  assert.doesNotMatch(filters, /class="check"/)
  // The filters take the rest of the title's row, else rows of their own under it: nothing pushes
  // them right (an empty band under the title) and they never scroll sideways out of view.
  assert.ok(own.includes(".filters{display:flex;flex:1 1 880px;flex-wrap:wrap;align-items:center;gap:6px}.filters input[type=search]{flex:1 1 200px;min-width:0;max-width:36rem}"))
  assert.doesNotMatch([...own.matchAll(/\.filters[^{]*\{[^}]*\}/g)].join(""), /margin-left:auto|nowrap|overflow-x|width:100%/)
  assert.ok(own.includes("@media (max-width:600px){.top{position:static}.group,.shot{scroll-margin-top:12px}}"), "on a phone the header's rows scroll away with the page")
  // Checkboxes and dropdown arrows are the ground's (src/web-look.js), not tinted here.
  assert.doesNotMatch(own, /input\[type=checkbox\]\{[^}]*(?:accent-color|background|border)/)
})

test("/data answers with an ETag of the screenshots folder, 304 while nothing changed, and names each new shot", async (t) => {
  const workspace = await emptyWorkspace(t)
  const [first] = await writeShots(workspace, 1, () => ({ recorded: true }))
  const { get } = await served(t, workspace)
  const answer = await get("/data")
  const data = JSON.parse(answer.body.toString())
  assert.deepEqual([answer.status, data.count, data.ids], [200, 1, [first]])
  assert.match(data.etag, /^"[\w-]{27}"$/)
  assert.equal(answer.headers.etag, data.etag)
  assert.ok((await get("/")).body.toString().includes(`<body data-tag="${data.etag.replaceAll('"', "&quot;")}" `), "the page knows the state it drew")
  const same = await get("/data", { headers: { "if-none-match": data.etag } })
  assert.deepEqual([same.status, same.body.length], [304, 0])
  const saved = await saveFrames(workspace, [Buffer.from("png")])
  const added = await get("/data", { headers: { "if-none-match": data.etag } })
  const now = JSON.parse(added.body.toString())
  assert.equal(added.status, 200)
  assert.notEqual(now.etag, data.etag)
  assert.deepEqual(now.ids, [path.basename(saved.files[0], ".png"), first], "the new shot first")
})

test("a motion shot shows a sparkline per signal with markers that open its frames, and each verdict as checked on read", async (t) => {
  const workspace = await emptyWorkspace(t)
  const spec = validateMotionSpec(motionSpec({ unknown: true })).spec
  const plan = planMotion(spec, { scenario: "sweep" }).plan
  const shoot = async (change = (trace) => trace) => {
    const saved = await saveFrames(workspace, [solidPNG(8, 5, [10, 10, 10]), solidPNG(8, 5, [200, 10, 10])])
    const id = path.basename(saved.files[0], ".png")
    const built = buildMotionRecord({ id, plan, spec: { file: "motion/spec.json", sha256: createHash("sha256").update("spec").digest("hex") }, mode: "owned",
      attempts: [{ n: 1, captures: true, reset: "page-load", trace: { samples: aileronSamples(plan) }, shots: [{ tick: 40, view: "page", keys: [], file: `${id}-2.png` }] }], budget: captureBudget(plan).summary() })
    assert.equal(built.ok, true, built.reason)
    await writeFile(path.join(saved.folder, built.sidecar.file), built.sidecar.text)
    await recordShot(workspace, id, { source: "agent", agent: "coder-1", role: "coder", viewport: { width: 8, height: 5 }, question: "Does the aileron follow?", trace: change(built.trace) })
    return id
  }
  const sound = await shoot()
  const broken = await shoot((trace) => ({ ...trace, overall: "pass" }))
  const { get } = await served(t, workspace)
  const html = (await get("/")).body.toString()
  const card = html.slice(html.indexOf(`<article class="shot" id="${sound}"`), html.indexOf("</article>", html.indexOf(`id="${sound}"`)))
  assert.match(card, /<span class="pill t-warn">motion unknown<\/span>/, "one unknown expectation leaves the whole unknown")
  assert.match(card, /Scenario <b>sweep<\/b>, re-judged from its raw trace · owned clock/)
  assert.deepEqual([...card.matchAll(/<figure class="spark"><figcaption><b>([^<]+)<\/b> <span class="muted">([^<]+)<\/span><\/figcaption><svg viewBox="0 0 240 44"/g)].map((match) => [match[1], match[2]]),
    [["aileron", "0 – 20 deg"], ["input.roll", "0 – 1"], ["flap.down", "false – true"], ["gear.locked", "false – true"]])
  assert.match(card, /<path class="band" d="M4\.0,40\.0L[\d.,L]+Z"\/><polyline class="line" points="4\.0,40\.0 [\d., ]+"\/>/, "the aileron's band and line from its envelope")
  assert.match(card, /<line class="step" x1="[\d.]+" x2="[\d.]+" y1="0" y2="44"><title>full-right at 200 ms<\/title><\/line>/)
  assert.match(card, /<rect class="unk" x="4\.0" y="0" width="[\d.]+" height="44"><title>unknown \(null\) 0–1000 ms<\/title><\/rect>/, "the gear lock the page never reported, shaded")
  assert.match(card, new RegExp(`<a class="mk" href="#${sound}/2" data-i="1"><circle class="mk" cx="[\\d.]+" cy="[\\d.]+" r="4"/><title>0\\.67 s: 20 · frame 2</title></a>`), "the kept frame's marker opens it")
  assert.match(card, /<li><span class="pill t-ok">pass<\/span><b>aileron-follows<\/b> <span class="muted">reaches<\/span><span class="crit">C1<\/span><\/li>/)
  assert.match(card, /<li><span class="pill t-warn">unknown<\/span><b>gear-locks<\/b> <span class="muted">holds · null<\/span><span class="crit">C2<\/span><\/li>/)
  assert.ok(card.includes('data-i="1" data-cap="frame 2 of 2 · 666.667 ms, 266.667 ms after flap; binding unbound (no capture check)"'), "the frame's caption says when it was taken and how it is bound")
  const bad = html.slice(html.indexOf(`<article class="shot" id="${broken}"`), html.indexOf("</article>", html.indexOf(`id="${broken}"`)))
  assert.match(bad, /<span class="pill t-warn">motion unknown<\/span> <span class="muted">motion: unknown \(malformed: the overall result does not follow from the verdicts\)<\/span>/)
  assert.ok(!bad.includes('class="spark"'), "a record that does not check out draws nothing from its numbers")
})

test("what the describer lists besides its answer counts as the shot's problems, and its text keeps a light markdown", async (t) => {
  const workspace = await emptyWorkspace(t)
  await writeShots(workspace, 1, () => ({ source: "agent", agent: "nurel", recorded: true, consoleErrors: [], pageErrors: [], failedRequests: [],
    description: "Subject: partly visible\n\nThe **F** is `rotated`.\nIt lies on its side.\n\n# Detail\n1. one\n2. two\n\nOther problems in the scene:\n- Blown-out exposure\n- Floating wheel\n\nPhysical / 3D plausibility:\n- Strut through the wing – medium confidence.\n(Positions are on a 0-1000 grid of the picture.)\n\nOther problems: none" }))
  const { get } = await served(t, workspace)
  const html = (await get("/")).body.toString()
  assert.ok(html.includes("<p>Subject: partly visible</p><p>The <b>F</b> is <code>rotated</code>.<br>It lies on its side.</p><h4>Detail</h4><ol><li>one</li><li>two</li></ol><h4>Other problems in the scene</h4><ul><li>Blown-out exposure</li><li>Floating wheel</li></ul>"))
  assert.ok(html.includes("<ul class=\"probs\"><li><b>seen</b>Blown-out exposure</li><li><b>seen</b>Floating wheel</li><li><b>physical</b>Strut through the wing – medium confidence.</li></ul>"))
  assert.ok(html.includes('<span class="pill t-bad">2 problems</span><span class="pill t-warn">1 plausibility note</span>'))
  assert.ok(html.includes('data-who="main" data-kind="app" data-p="3"'), "the filters count them")
})

test("a task's progress lines up each view it rendered more than once, oldest first, and a search finds shots by every word", async (t) => {
  const workspace = await emptyWorkspace(t)
  const task = { id: `task-${"7".repeat(32)}`, title: "Biplane model", state: "fixing", agent: "coder-1" }
  const views = ["front", "right", "back", "left", "material", "wireframe"]
  const [older, newer, page] = await writeShots(workspace, 3, (n) => n < 2 ? { kind: "render", source: "blender", agent: "coder-1", task, title: "models/biplane.glb", model: { file: "models/biplane.glb", triangles: 1000 + n },
    views, labels: views.map((view) => `${view}, from 20 degrees above`), frameCount: 6, viewport: { width: 640, height: 400 }, question: n ? "Are the roundels flat now?" : null, recorded: true }
    : { source: "agent", agent: "nurel", task, url: "http://localhost:4611/", question: "Does the hangar door fit the wingspan?", recorded: true })
  const { get } = await served(t, workspace)
  const html = (await get("/?view=tasks&show=all")).body.toString()
  assert.ok(html.includes(`<button class="small" type="button" data-progress="${task.id}">Progress · 6 views</button>`))
  assert.ok(html.includes(`id="${older}" data-who="coder" data-kind="render" data-p="0" data-latest="0"`) && html.includes(`id="${newer}" data-who="coder" data-kind="render" data-p="0" data-latest="1"`), "latest per view keeps the newer render")
  assert.ok(html.includes(`id="${page}" data-who="main" data-kind="app" data-p="0" data-latest="1"`))
  const progress = (await get(`/progress?g=${task.id}`)).body.toString()
  assert.deepEqual([...progress.matchAll(/<h3><span class="mono">models\/biplane\.glb<\/span> · ([^<]+) <span class="muted">v1 → v2, oldest to newest<\/span><\/h3>/g)].map((match) => match[1]), views.map((view) => `${view}, from 20 degrees above`))
  assert.ok(progress.indexOf(`data-shot="${older}" data-i="1"`) < progress.indexOf(`data-shot="${newer}" data-i="1"`), "oldest first")
  assert.match(progress, new RegExp(`data-cap="v2 · before review · coder-1 · right, from 20 degrees above" data-shot="${newer}" data-i="1"`))
  assert.match((await get("/progress?g=nothing")).body.toString(), /This task has no shots any more/)
  const search = async (query) => JSON.parse((await get(`/search?q=${encodeURIComponent(query)}`)).body.toString()).ids
  assert.deepEqual(await search("ROUNDELS flat"), [newer])
  assert.deepEqual((await search("biplane")).sort(), [older, newer, page].sort(), "the task's title finds all its shots")
  assert.deepEqual(await search("roundels hangar"), [], "every word must be found")
})

test("the page's script compiles, loads from its own address only and takes no handler from markup", async (t) => {
  const workspace = await emptyWorkspace(t)
  await writeShots(workspace, 30, () => ({ question: "Visible?", recorded: true }))
  const { get } = await served(t, workspace)
  const page = await get("/")
  const html = page.body.toString()
  const policy = page.headers["content-security-policy"]
  assert.match(policy, /script-src 'self';/)
  assert.doesNotMatch(policy, /script-src[^;]*'unsafe-inline'/)
  const scripts = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)]
  assert.equal(scripts.length, 1)
  assert.match(scripts[0][1], /^ src="\/app\.[0-9a-f]{20}\.js\?t=[^"]+"$/)
  assert.equal(scripts[0][2], "", "no inline script")
  const script = await get(scripts[0][1].match(/src="([^"?]+)/)[1])
  assert.doesNotThrow(() => new vm.Script(script.body.toString()), "the script parses")
  assert.doesNotMatch(html, /\son[a-z]+=/i, "no inline handlers")
})

test("the page's script and style are served at their content hash, kept for good, typed, and only with the token at the gallery's host", async (t) => {
  const workspace = await emptyWorkspace(t)
  await writeShots(workspace, 3, () => ({ question: "Visible?", recorded: true }))
  const { gallery, get } = await served(t, workspace)
  const assets = galleryAssets()
  const html = (await get("/")).body.toString()
  const token = encodeURIComponent(gallery.token)
  assert.ok(html.includes(`<script src="/app.${assets.js.hash}.js?t=${token}">`), "the page names the script's current hash")
  assert.ok(html.includes(`<link rel="stylesheet" href="/app.${assets.css.hash}.css?t=${token}">`), "the page names the style's current hash")
  assert.ok(!html.includes(assets.css.text.slice(0, 200)) && !html.includes("const freshness ="), "neither is inline")
  for (const [ext, type] of [["js", "text/javascript; charset=utf-8"], ["css", "text/css; charset=utf-8"]]) {
    const route = `/app.${assets[ext].hash}.${ext}`
    assert.equal(createHash("sha256").update(assets[ext].text).digest("hex").slice(0, 20), assets[ext].hash, "the hash is the content's")
    const plain = await get(route)
    assert.equal(plain.status, 200)
    assert.equal(plain.headers["content-type"], type)
    assert.equal(plain.headers["cache-control"], "private, max-age=31536000, immutable")
    assert.equal(plain.headers["x-content-type-options"], "nosniff")
    assert.equal(plain.body.toString(), assets[ext].text)
    const packed = await get(route, { headers: { "accept-encoding": "gzip" } })
    assert.equal(packed.headers["content-encoding"], "gzip")
    assert.equal(gunzipSync(packed.body).toString(), assets[ext].text)
    for (const [encoding, compressed] of [["gzip;q=0, identity;q=1", false], ["gzip;q=0.000", false], ["br, *;q=0, identity;q=1", false],
      ["gzip;q=0, *;q=1", false], ["gzip;q=0.2", true], ["br, *;q=0.8", true], ["GZIP;Q=1", true], ["gzip ; q=0.5", true],
      ["x-gzip, identity;q=0", true], ["x-gzip;q=0, identity;q=1", false]]) {
      const answer = await get(route, { headers: { "accept-encoding": encoding } })
      assert.equal(answer.headers["content-encoding"], compressed ? "gzip" : undefined, encoding)
      assert.equal((compressed ? gunzipSync(answer.body) : answer.body).toString(), assets[ext].text, encoding)
    }
    assert.equal((await get(route, { method: "HEAD" })).body.length, 0)
    assert.equal((await request(gallery.port, { target: route })).status, 403, "no token")
    assert.equal((await request(gallery.port, { target: `${route}?t=${"x".repeat(gallery.token.length)}` })).status, 403, "a wrong token")
    assert.equal((await get(route, { host: `evil.example:${gallery.port}` })).status, 403, "another host")
    assert.equal((await get(`/app.${"0".repeat(20)}.${ext}`)).status, 404, "a stale hash")
  }
})

test("the page and list honor an explicit gzip refusal and wildcard compression", async (t) => {
  const workspace = await emptyWorkspace(t)
  await writeShots(workspace, 3, () => ({ question: "Visible?", recorded: true }))
  const { get } = await served(t, workspace)
  for (const route of ["/", "/list"]) {
    const plain = await get(route)
    for (const [encoding, compressed] of [["gzip;q=0, identity;q=1", false], ["gzip;q=0, *;q=1", false], ["*;q=0.5", true],
      ["x-gzip, identity;q=0", true], ["x-gzip;q=0, identity;q=1", false]]) {
      const answer = await get(route, { headers: { "accept-encoding": encoding } })
      assert.equal(answer.headers["content-encoding"], compressed ? "gzip" : undefined, `${route}: ${encoding}`)
      assert.deepEqual(compressed ? gunzipSync(answer.body) : answer.body, plain.body)
    }
  }
})

test("a real-time frame's caption, on its card and in the progress, states its request time, its bracket and the input it crosses; an unchecked record's timing is never shown", async (t) => {
  const workspace = await emptyWorkspace(t)
  const plan = planMotion(validateMotionSpec(motionSpec({ unknown: true })).spec, { scenario: "sweep" }).plan
  const task = { id: `task-${"8".repeat(32)}`, title: "Aileron", state: "fixing", agent: "coder-1" }
  // Captured between ticks 23 (383.3 ms) and 26 (433.3 ms), across the flap input at 400 ms.
  const shoot = async (change = (trace) => trace) => {
    const saved = await saveFrames(workspace, [solidPNG(8, 5, [10, 10, 10])])
    const id = path.basename(saved.files[0], ".png")
    const built = buildMotionRecord({ id, plan, spec: { file: "motion/spec.json", sha256: createHash("sha256").update("spec").digest("hex") }, mode: "real",
      attempts: [{ n: 1, captures: true, reset: "page-load", trace: { samples: aileronSamples(plan) }, shots: [{ tick: 23, view: "page", keys: [], file: `${id}.png`, pageMs: [383.3, 433.3], bracket: { before: 23, after: 26, latencyMs: 2 } }] }],
      budget: captureBudget(plan).summary() })
    assert.equal(built.ok, true, built.reason)
    await writeFile(path.join(saved.folder, built.sidecar.file), built.sidecar.text)
    await recordShot(workspace, id, { source: "agent", agent: "coder-1", role: "coder", task, url: "http://localhost:4611/", viewport: { width: 8, height: 5 }, trace: change(built.trace) })
    return id
  }
  const sound = await shoot()
  const forged = await shoot((trace) => ({ ...trace, raw: { ...trace.raw, sha256: "0".repeat(64) }, frames: trace.frames.map((frame) => ({ ...frame, atMs: 123456 })) }))
  const { get } = await served(t, workspace)
  const caption = "asked at 383.333 ms, shown between ticks 23 and 26 (383.3–433.3 ms), across flap (at 400 ms): it may show the state before or after it; binding bracketed (real time, latency 2 ms)"
  const html = (await get("/")).body.toString()
  assert.ok(html.includes(`<a class="f" href="/shot/${sound}.png?t=`) && html.includes(`data-i="0" data-cap="frame 1 · ${caption}"`), "the card's frame, which the viewer captions from")
  const progress = (await get(`/progress?g=${task.id}`)).body.toString()
  assert.ok(progress.includes(`data-cap="v1 · before review · coder-1 · frame 1 · ${caption}" data-shot="${sound}"`), "the progress row's caption, from the same checked read")
  assert.ok(progress.includes(`data-cap="v2 · before review · coder-1 · frame 1" data-shot="${forged}"`), "a record that does not check out lends the caption no timing")
  assert.ok(!html.includes("123456") && !progress.includes("123456") && !html.includes("123.46"), "its forged time reaches no caption")
  assert.match(html, /motion: unknown \(malformed: the raw trace&#39;s sha256 does not match the record\)/)
})

// The fixture's aileron on its owned clock, sampled every tick: it follows the roll command at 100 °/s.
function aileronSamples(plan) {
  const sim = { roll: 0, aileron: 0, flap: false }
  const applied = new Set()
  return Array.from({ length: Math.round(plan.scenario.endMs / plan.scenario.stepMs) + 1 }, (_, tick) => {
    const t = tick * plan.scenario.stepMs
    if (tick) {
      const left = 20 * sim.roll - sim.aileron
      const most = 0.1 * plan.scenario.stepMs
      sim.aileron += Math.abs(left) <= most ? left : Math.sign(left) * most
    }
    const due = plan.scenario.steps.filter((step) => step.at <= t + 1e-6 && !applied.has(step.index))
    due.forEach((step) => {
      applied.add(step.index)
      if (step.action.kind === "set") sim.roll = step.action.values.roll
      else sim.flap = true
    })
    return { tick, t, cells: [Math.round(sim.aileron * 1000) / 1000, sim.roll, sim.flap, "null"], ...due.length ? { steps: due.map((step) => ({ index: step.index, applied: true })) } : {} }
  })
}

// Forty shots: task A's (even, before review, then review 1, then the fixes after it) and task B's
// (odd) interleaved, and the last four for no task.
// Phase 4's budget (gallery-design.md section 5): the first page of a 500-shot gallery stays small,
// whatever the shots are, as only its first page is drawn; /list (median of each query's fastest of
// three) stays under half of the same server's full draw (/?all=1, fastest of three, read + html
// server timings) at any load: both slow together on a busy or a slow machine, and a list that reads
// or draws everything takes as long as the full draw. Its 40 ms budget is reported when missed.
// Measured on this 500-shot fixture:
// - Phases (revision check / listPage / readMotions / galleryList / JSON): Apple Silicon macOS
//   median 8.4 ms (5.8 / 1.4 / 0.02 / 1.0 / 0.16 ms); Linux Xeon E5-1650 v2 @ 3.50 GHz median
//   28.2 ms (14.8 / 5.5 / 0.06 / 5.8 / 0.64 ms).
// - /list vs /?all=1 ratio: Apple Silicon macOS 17.0–19.1% (6.6–7.2 ms vs 37.6–40.8 ms); Linux
//   Xeon E5-1650 v2 loaded 10.9–15.4% (23.6–33.2 ms vs 189.1–215.7 ms).
test("a 500-shot gallery's page stays within its byte budget and /list stays under half the full draw", async (t) => {
  const workspace = await emptyWorkspace(t)
  const description = `Subject: visible\n\n${"The fuselage band shows the white F upright on the port flank. ".repeat(14)}\n\nOther problems:\n- The windscreen reads as a flat sheet.`
  const tasks = Array.from({ length: 50 }, (_, n) => ({ id: `task-${String(n).padStart(32, "0")}`, title: `Task ${n}: polish the F3F model's decals and bake`, state: ["merged", "fixing", "reviewing"][n % 3], agent: `coder-${n % 3}` }))
  await writeShots(workspace, 500, (n) => ({ source: "agent", agent: tasks[n % 50].agent, task: tasks[n % 50], url: "http://127.0.0.1:4611/?review=1&focus=Decal",
    viewport: { width: 1280, height: 800 }, frameCount: 1 + (n % 4), question: "Close view of the fuselage cheatline band decal: is the white F centred on the red band, upright, not mirrored?",
    description, consoleErrors: n % 7 ? [] : ["TypeError: Cannot read properties of undefined (reading 'uv')"], pageErrors: [], failedRequests: [], recorded: true }))
  const { get } = await served(t, workspace)
  const page = await get("/")
  t.diagnostic(`500 shots: page ${page.body.length} bytes`)
  assert.ok(page.body.length < PAGE_BUDGET, `the page is ${page.body.length} bytes, its budget ${PAGE_BUDGET}`)
  // Each query's fastest of three: a busy machine (a full suite beside other work) slows some answers,
  // never the cost of the work itself, which the fastest still shows.
  const times = []
  for (const query of ["", "&kind=image", "&q=fuselage", "&view=tasks", "&problems=1", "&cursor=" + PAGE, "&who=coder", "&order=oldest"]) {
    const tries = []
    for (let i = 0; i < 3; i++) {
      const answer = await get(`/list?${query.slice(1)}`)
      assert.equal(answer.status, 200)
      tries.push(Number(/^list;dur=([\d.]+)$/.exec(answer.headers["server-timing"])[1]))
    }
    times.push(Math.min(...tries))
  }
  const median = times.toSorted((a, b) => a - b)[times.length >> 1]
  const fullTries = []
  for (let i = 0; i < 3; i++) {
    const full = await get("/?all=1")
    assert.equal(full.status, 200)
    const timing = /read;dur=([\d.]+),\s*html;dur=([\d.]+)/.exec(full.headers["server-timing"])
    assert.ok(timing, `missing read/html server-timing: ${full.headers["server-timing"]}`)
    fullTries.push(Number(timing[1]) + Number(timing[2]))
  }
  const fullDraw = Math.min(...fullTries)
  const share = (median / fullDraw * 100).toFixed(1)
  t.diagnostic(`/list server time: median ${median} ms of each query's fastest ${times.join(", ")}; full draw ${fullDraw.toFixed(1)} ms (${share}%)`)
  assert.ok(median < fullDraw / 2, `/list took a median of ${median} ms vs full draw ${fullDraw.toFixed(1)} ms (${share}%, limit 50%)`)
  // The 40 ms is reported, not judged: one loaded run of a slow machine measured 36 to 51 ms for the same work.
  if (median >= 40) t.diagnostic(`/list is over its 40 ms budget on this machine (load ${loadavg()[0].toFixed(1)} on ${cpus().length} cores)`)
})

function interleavedShots(n) {
  const a = { id: `task-${"a".repeat(32)}`, title: "Task A", state: "fixing", agent: "coder-a" }
  const b = { id: `task-${"b".repeat(32)}`, title: "Task B", state: "reviewing", agent: "coder-b" }
  if (n >= 36) return { source: "services", question: `Shot ${n}`, recorded: true }
  if (n % 2) return { source: "agent", agent: "coder-b", task: b, question: `Shot ${n}`, recorded: true }
  const review = n < 12 ? {} : { review: { id: "review-a1", round: 1, reviewer: "code-review", active: n < 24 } }
  return { source: "agent", agent: "coder-a", task: a, ...review, question: `Shot ${n}`, recorded: true }
}

test("an image check written to the image library after the gallery read its data changes the revision and the problems filter", async (t) => {
  const workspace = await emptyWorkspace(t)
  const saved = await saveFrames(workspace, [solidPNG(8, 8, [200, 0, 0])])
  const id = path.basename(saved.files[0], ".png")
  await recordShot(workspace, id, { kind: "render", agent: "nurel", model: { file: "models/a.glb" } })
  const { get } = await served(t, workspace)
  const problems = async () => JSON.parse((await get("/list?problems=1")).body.toString())
  const before = await problems()
  assert.deepEqual(before.ids, [], "no problems yet, and the gallery's data is cached")
  const etag = JSON.parse((await get("/data")).body.toString()).etag
  const library = await readLibrary(workspace)
  const frame = [...library.records.values()].find((record) => record.shots.some((link) => link.id === id))
  await updateImage(workspace, frame.hash, { check: { verdict: "does not match", text: "✗ wrong", expect: "right", model: "eyes", at: 1, images: [frame.id] } })
  assert.notEqual(JSON.parse((await get("/data")).body.toString()).etag, etag, "the check changes the revision")
  const after = await problems()
  assert.deepEqual(after.ids, [id], "and the problems filter finds the shot at once")
  assert.notEqual(after.revision, before.revision)
})

test("a compare link's two shots, both far past the first page, are placed by one focus", async (t) => {
  const workspace = await emptyWorkspace(t)
  const ids = await writeShots(workspace, 200, (n) => ({ source: "agent", agent: "nurel", question: `Shot ${n}`, recorded: true }))
  const { get } = await served(t, workspace)
  const [a, b] = [ids[99], ids[0]]
  const listed = JSON.parse((await get(`/list?focus=${a},${b}`)).body.toString())
  assert.ok(listed.ids.includes(a) && listed.ids.includes(b), "both shots are on the page")
  assert.equal(listed.focus, a)
  assert.match(listed.html, new RegExp(`<article class="shot" id="${a}"`))
  assert.match(listed.html, new RegExp(`<article class="shot" id="${b}"`), "both drawn in full")
})

test("a page whose focus the filters hide draws its controls for the query it shows, with the filters cleared", async (t) => {
  const workspace = await emptyWorkspace(t)
  const ids = await writeShots(workspace, 40, interleavedShots)
  const { get } = await served(t, workspace)
  const html = (await get(`/?group=task-${"b".repeat(32)}&problems=1&focus=${ids[0]}`)).body.toString()
  assert.match(html, new RegExp(`<article class="shot" id="${ids[0]}"`), "the task A shot is placed")
  assert.match(html, /data-query="tests=1"/)
  assert.doesNotMatch(html, /<option value="task-b{32}" selected>/, "the task control no longer claims task B")
  assert.match(html, /<input id="problems" type="checkbox"> Problems only/)
})

test("a task's filter in the address sets the task control the server draws", async (t) => {
  const workspace = await emptyWorkspace(t)
  await writeShots(workspace, 40, interleavedShots)
  const { get } = await served(t, workspace)
  const html = (await get(`/?group=task-${"b".repeat(32)}&problems=1&kind=app`)).body.toString()
  assert.match(html, new RegExp(`<option value="task-${"b".repeat(32)}" selected>Task B</option>`))
  assert.match(html, /<option value="app" selected>App<\/option>/)
  assert.match(html, /<input id="problems" type="checkbox" checked> Problems only/)
  assert.match(html, /data-query="kind=app&amp;group=task-b{32}&amp;problems=1"/)
})

test("the page's default view is one timeline, newest first, a shot of no task included, each card labelled with its task and review round; by task is drawn by the server", async (t) => {
  const workspace = await emptyWorkspace(t)
  const ids = await writeShots(workspace, 40, interleavedShots)
  const { get } = await served(t, workspace)
  const html = (await get("/")).body.toString()
  const cards = (text) => [...text.matchAll(/<article class="shot(?: stub)?" id="([^"]+)"/g)].map((match) => match[1])
  assert.deepEqual(cards(html), ids.toReversed(), "newest first, whatever task")
  assert.match(html, new RegExp(`id="${ids[30]}"[\\s\\S]*?<p class="ctx"><a href="#task-a{32}" data-g="task-a{32}">Task A</a> · <span>after review 1 · code-review</span></p>`), "a fix after review 1 says so")
  assert.match(html, new RegExp(`id="${ids[39]}"[\\s\\S]*?<p class="ctx"><span>not for a task</span></p>`))
  assert.doesNotMatch(html, /<section class="sec group"/, "no task's section waits hidden in the timeline")
  assert.match(html, /<div id="order" class="seg" role="group" aria-label="Order" hidden><button class="small" type="button" data-order="newest" aria-pressed="true">Newest first<\/button><button class="small" type="button" data-order="oldest" aria-pressed="false">Oldest first<\/button><button class="small" type="button" data-order="tasks" aria-pressed="false">By task<\/button><button class="small" type="button" data-order="films" aria-pressed="false">Films<\/button><button class="small" type="button" data-order="assets" aria-pressed="false">Assets<\/button><\/div>/)
  assert.deepEqual(cards((await get("/?order=oldest")).body.toString()), ids, "oldest first")
  const tasks = (await get("/?view=tasks")).body.toString()
  assert.match(tasks, /<body [^>]*data-view="tasks" data-query="view=tasks"/)
  assert.match(tasks, /data-order="tasks" aria-pressed="true"/)
  assert.deepEqual([...tasks.matchAll(/<section class="sec group" id="([^"]+)"/g)].map((match) => match[1]), ["other", `task-${"b".repeat(32)}`, `task-${"a".repeat(32)}`], "tasks by their latest shot")
  const a = tasks.slice(tasks.indexOf(`<section class="sec group" id="task-${"a".repeat(32)}"`))
  assert.deepEqual([...a.matchAll(/<h3 class="round">([^<]+)<\/h3>/g)].map((match) => match[1]), ["after review 1 · code-review", "review 1 · code-review", "before review"], "task A's rounds as dividers in time order")
  assert.deepEqual(cards(a), ids.filter((_, n) => n < 36 && n % 2 === 0).toReversed(), "each task's shots newest first under its rounds")
  const b = JSON.parse((await get(`/list?group=task-${"b".repeat(32)}`)).body.toString())
  assert.deepEqual([b.shown, b.total, b.query, b.counts.task[`task-${"a".repeat(32)}`]], [18, 40, `group=task-${"b".repeat(32)}`, 18], "a task's filter, with every task's count for the side list")
})

test("a card reserves its picture's own shape, from the size the image library read, before it loads", async (t) => {
  const workspace = await emptyWorkspace(t)
  const saved = await saveFrames(workspace, [solidPNG(6, 9, [10, 20, 30])])
  const id = path.basename(saved.files[0], ".png")
  await recordShot(workspace, id, { source: "agent", agent: "nurel", url: "http://localhost:4611/", viewport: { width: 1280, height: 800 }, question: "Portrait?" })
  const [old] = await writeShots(workspace, 1, () => ({ question: "Visible?", viewport: { width: 1280, height: 800 }, recorded: true }))
  const { get } = await served(t, workspace)
  const html = (await get("/")).body.toString()
  assert.match(html, new RegExp(`<article class="shot" id="${id}" [^>]*style="--ar:6/9">`), "the frame as captured, not its page's viewport")
  assert.match(html, new RegExp(`<img src="/thumb/${id}\\.png\\?t=[^"]+" width="6" height="9"`))
  assert.match(html, new RegExp(`<article class="shot" id="${old}" [^>]*style="--ar:1280/800">`), "a frame the library does not know takes its page's viewport")
})

const browser = await testBrowser()

test("in a real browser the views and filters are drawn by the server, kept in the address with Back and Forward, the view remembered, and a link to a shot still lands on it", { skip: !browser && "no headless Chromium on this machine", timeout: 120000 }, async (t) => {
  const workspace = await emptyWorkspace(t)
  const ids = await writeShots(workspace, 40, interleavedShots)
  const { gallery } = await served(t, workspace)
  const url = `http://localhost:${gallery.port}/?t=${gallery.token}`
  const a = ids.filter((_, n) => n < 36 && n % 2 === 0).toReversed()
  const b = ids.filter((_, n) => n < 36 && n % 2).toReversed()
  const other = ids.slice(36).toReversed()
  const report = await openPage(url, { browser, width: 1280, height: 800, deadline: Date.now() + 100000 }, async (session) => {
    const value = async (expression) => {
      const reply = await session.page("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
      return reply.result.value
    }
    const until = (expression, label) => waitFor(() => value(expression), 15000).catch(() => assert.fail(label))
    const cards = "[...document.querySelectorAll('main article.shot')].filter((card) => card.offsetParent).map((card) => card.id)"
    const showing = (list, label) => until(`JSON.stringify(${cards}) === ${JSON.stringify(JSON.stringify(list))} && !document.body.classList.contains("busy")`, label)
    const pressed = () => value("document.querySelector('#order [aria-pressed=true]').textContent")
    const order = (text) => value(`[...document.querySelectorAll("#order button")].find((button) => button.textContent === ${JSON.stringify(text)}).click()`)
    const query = () => value("new URLSearchParams(location.search).toString().replace(/^t=[^&]*&?/, '')")
    const byTask = "[...document.querySelectorAll('main section.group')].flatMap((section) => [section.dataset.g, ...[...section.querySelectorAll('h3.round, article.shot')].map((item) => item.tagName === 'H3' ? item.textContent.trim() : item.id)])"
    const tasks = ["other", "not for a task", ...other, `task-${"b".repeat(32)}`, "before review", ...b,
      `task-${"a".repeat(32)}`, "after review 1 · code-review", ...a.slice(0, 6), "review 1 · code-review", ...a.slice(6, 12), "before review", ...a.slice(12)]
    assert.equal(await pressed(), "Newest first")
    await showing(ids.toReversed(), "by default one timeline, newest first")
    await order("Oldest first")
    await showing(ids, "oldest first")
    assert.equal(await query(), "order=oldest", "the view is in the address")
    await until(`!document.getElementById(${JSON.stringify(ids[0])}).classList.contains("stub")`, "the oldest shot, drawn as a placeholder, fills in once it is on screen")
    await order("By task")
    await until(`JSON.stringify(${byTask}) === ${JSON.stringify(JSON.stringify(tasks))}`, "tasks by latest activity, each newest first under its rounds in time order")
    // Back and Forward put the view, its controls and its list back.
    await value("history.back()")
    await showing(ids, "Back returns to oldest first")
    assert.deepEqual([await pressed(), await query()], ["Oldest first", "order=oldest"])
    await value("history.forward()")
    await until(`JSON.stringify(${byTask}) === ${JSON.stringify(JSON.stringify(tasks))}`, "Forward returns to by task")
    assert.equal(await pressed(), "By task")
    await session.reload()
    assert.equal(await pressed(), "By task", "the address's view is drawn by the server")
    assert.deepEqual(await value(byTask), tasks)
    assert.deepEqual(await value(`Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)])`), [[`nurelcode.gallery.order:${workspace}`, "tasks"]], "the view kept per project")
    // Opened by a link to a shot with no view in its address, the remembered view is shown and the
    // page lands on the shot and marks it. (A new address: a reload would put back the scroll position instead.)
    const far = a.at(-1)
    await value("window.before = true")
    await session.page("Page.navigate", { url: `${url}&from=link#${far}` })
    await until(`(() => { const card = !window.before && document.getElementById(${JSON.stringify(far)}); const box = card && card.getBoundingClientRect()
      return Boolean(box) && document.body.dataset.view === "tasks" && !card.classList.contains("stub") && card.classList.contains("hit") && getComputedStyle(card).outlineStyle === "solid" && box.top >= 0 && box.bottom <= innerHeight })()`, "the linked shot is drawn, in view and marked")
    assert.notEqual(await value("scrollY"), 0)
    // Outside "By task" a task's link filters to its shots, and the filter is in the address.
    await order("Newest first")
    await showing(ids.toReversed(), "newest first again")
    await value(`document.querySelector(".side a[data-g='task-${"b".repeat(32)}']").click()`)
    await showing(b, "the task's shots only")
    assert.equal(await value("document.getElementById('count').textContent"), "18 of 40 shots")
    assert.equal(await query(), `group=task-${"b".repeat(32)}`)
    assert.equal(await value("document.getElementById('tk').value"), `task-${"b".repeat(32)}`)
    return session.report
  })
  assert.deepEqual([report.pageErrors, report.consoleErrors], [[], []], "the page reported no errors")
})

test("in a real browser a link to a shot past the first page, or a focus in the address, places it through /list and lands on it", { skip: !browser && "no headless Chromium on this machine", timeout: 120000 }, async (t) => {
  const workspace = await emptyWorkspace(t)
  const ids = await writeShots(workspace, PAGE + 40, (n) => ({ source: "agent", agent: "nurel", question: `Shot ${n}`, recorded: true, ...n === 3 ? { pageErrors: ["boom"] } : {} }))
  const { gallery } = await served(t, workspace)
  const url = `http://localhost:${gallery.port}/?t=${gallery.token}`
  const report = await openPage(url, { browser, width: 1280, height: 800, deadline: Date.now() + 100000 }, async (session) => {
    const value = async (expression) => {
      const reply = await session.page("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
      return reply.result.value
    }
    const lands = (id, label) => waitFor(() => value(`(() => { const card = document.getElementById(${JSON.stringify(id)}); const box = card && card.getBoundingClientRect()
      return Boolean(box) && !card.classList.contains("stub") && card.classList.contains("hit") && box.top >= 0 && box.bottom <= innerHeight })()`), 15000).catch(() => assert.fail(label))
    await waitFor(() => value("document.readyState === 'complete'"), 15000)
    assert.equal(await value(`Boolean(document.getElementById(${JSON.stringify(ids[0])}))`), false, "the oldest shot is past the first page")
    await value(`location.hash = ${JSON.stringify(ids[0])}`)
    await lands(ids[0], "a hash past the first page is placed and landed on")
    await session.page("Page.navigate", { url: `${url}&focus=${ids[1]}` })
    await lands(ids[1], "a focus in the address lands too")
    assert.equal(await value("location.search + location.hash"), `?t=${gallery.token}#${ids[1]}`, "the focus becomes the page's hash")
    // A compare of a shot on the filtered page and one the filter hides: focusing both keeps both.
    await session.page("Page.navigate", { url: `${url}&problems=1#compare/${ids[3]}/1/${ids[4]}/1` })
    await waitFor(() => value(`!document.getElementById("compare").hidden && document.getElementById("ca").src.includes(${JSON.stringify(ids[3])}) && document.getElementById("cb").src.includes(${JSON.stringify(ids[4])})`).catch(() => false), 15000)
      .catch(() => assert.fail("the compare opens with the visible shot and the hidden one"))
    // A compare of two shots, both past the first page and far apart, opens with both.
    await session.page("Page.navigate", { url: `${url}&from=compare#compare/${ids[30]}/1/${ids[0]}/1` })
    await waitFor(() => value(`!document.getElementById("compare").hidden && document.getElementById("ca").src.includes(${JSON.stringify(ids[30])}) && document.getElementById("cb").src.includes(${JSON.stringify(ids[0])})`).catch(() => false), 15000)
      .catch(() => assert.fail("the compare opens with both shots"))
    for (const width of [1280, 390]) {
      await session.page("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: width < 700 })
      for (const mode of ["cside", "cswipe", "cside"]) {
        await value(`document.getElementById("${mode}").click()`)
        const boxes = await value('[...document.querySelectorAll("#cstage img")].map((img) => img.getBoundingClientRect().toJSON())')
        assert.equal(boxes.length, 2)
        assert.ok(boxes.every((box) => box.height > 120 && box.width > 120 && box.bottom <= 800), `${mode} at ${width}px shows both pictures`)
        if (mode === "cswipe") assert.deepEqual(boxes[0], boxes[1])
        if (mode === "cside") assert.ok(width < 700 ? boxes[0].bottom <= boxes[1].top : boxes[0].right <= boxes[1].left)
      }
    }
    return session.report
  })
  assert.deepEqual([report.pageErrors, report.consoleErrors], [[], []], "the page reported no errors")
})

test("scrolling through a day loads the next page once and hydrates the newly appended cards", { skip: !browser, timeout: 60000 }, async (t) => {
  const workspace = await emptyWorkspace(t)
  const ids = await writeShots(workspace, PAGE + 10)
  const { gallery } = await served(t, workspace)
  await openPage(gallery.url, { browser, width: 390, height: 840, deadline: Date.now() + 45000 }, async (session) => {
    const value = async (expression) => (await session.page("Runtime.evaluate", { expression, returnByValue: true })).result.value
    await waitFor(() => value("!document.body.classList.contains('busy') && Boolean(document.querySelector('.pager'))"), 10000)
    await value("document.querySelector('.pager').scrollIntoView()")
    const end = `document.getElementById('${ids[0]}')`
    await waitFor(() => value(`Boolean(${end})`), 10000)
    await value(end + ".scrollIntoView()")
    await waitFor(() => value(end + ".querySelector('.lead img')?.naturalWidth > 0"), 10000)
    assert.deepEqual(await value("[...document.querySelectorAll('main article.shot')].map(card => card.id)"), ids.toReversed())
    assert.equal(await value("document.querySelectorAll('.pager, [data-more]').length"), 0)
    assert.equal(await value("performance.getEntriesByType('resource').filter(item => new URL(item.name).searchParams.has('cursor')).length"), 1)
  })
})

test("in a real browser one video plays at a time, and the theater takes a playing card's video over from where it was while the cards let go of their clips", { skip: !browser && "no headless Chromium on this machine", timeout: 120000 }, async (t) => {
  const workspace = await emptyWorkspace(t)
  const clip = fileURLToPath(new URL("./fixtures/clip-vp9.mp4", import.meta.url))
  const ids = []
  for (const name of ["first", "second"]) {
    const id = path.basename((await saveFrames(workspace, [solidPNG(160, 90, [80, 125, 235])])).files[0], ".png")
    await recordShot(workspace, id, { kind: "video", source: "video", agent: "nurel", file: `${name}.mp4`, clip: await saveClip(workspace, id, clip), prompt: `The ${name} take`, fps: 12, seconds: "4" })
    ids.push(id)
  }
  const { gallery } = await served(t, workspace)
  const report = await openPage(`http://localhost:${gallery.port}/?t=${gallery.token}`, { browser, width: 1280, height: 800, deadline: Date.now() + 100000 }, async (session) => {
    const value = async (expression) => {
      const reply = await session.page("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true })
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
      return reply.result.value
    }
    const until = (expression, label) => waitFor(() => value(expression), 15000).catch(() => assert.fail(label))
    const card = (id) => `document.getElementById(${JSON.stringify(id)}).querySelector(".lead.clip video")`
    const playing = () => value("[...document.querySelectorAll('video')].filter((video) => !video.paused).map((video) => video.closest('article') ? video.closest('article').id : video.id)")
    await until(`Boolean(${card(ids[0])} && ${card(ids[1])})`, "both video cards are drawn")
    const poster = `${card(ids[0])}.nextElementSibling`
    await until(`${poster}.naturalWidth > 0 && ${poster}.offsetWidth > 0`, "the lazy poster is visible before playback")
    assert.equal(await value(`getComputedStyle(${poster}.closest("article")).opacity`), "1", "take status does not dim the artwork before hover")
    assert.equal(await value("performance.getEntriesByType('resource').some(item => new URL(item.name).pathname.startsWith('/shot/'))"), false, "cards share thumbnails with their strips")
    assert.deepEqual(await value(`[${card(ids[0])}.preload, ${card(ids[0])}.readyState]`), ["none", 0], "a card fetches nothing of its clip until it is played")
    assert.equal(await value(`getComputedStyle(document.getElementById(${JSON.stringify(ids[0])}).querySelector(".clen")).display !== "none" && document.getElementById(${JSON.stringify(ids[0])}).querySelector(".clen").textContent`), "4.00 s", "its length shows from its record before it is played")
    assert.equal(await value(`${card(ids[0])}.controls`), false, "its player's controls, which would read 0:00, wait until it is played")
    await value(`document.getElementById(${JSON.stringify(ids[0])}).querySelector(".cplay").click()`)
    await until(`${card(ids[0])}.currentTime > 0.5`, "the first card plays from its play button")
    assert.equal(await value(`${card(ids[0])}.controls`), true, "and then shows its player's controls")
    assert.equal(await value(`${poster}.offsetWidth`), 0, "the poster no longer covers the player")
    await value(`${card(ids[1])}.play()`)
    await until(`!${card(ids[1])}.paused && ${card(ids[1])}.currentTime > 0.3`, "the second card plays")
    assert.deepEqual(await playing(), [ids[1]], "starting the second card paused the first")
    assert.equal(await value(`getComputedStyle(document.getElementById(${JSON.stringify(ids[0])}).querySelector(".clen")).display`), "none", "once played, the player's own length shows instead")
    const at = await value(`${card(ids[1])}.currentTime`)
    await value(`document.querySelector('[data-theater="${ids[1]}"]').click()`)
    await until("!document.getElementById('theater').hidden && !document.getElementById('tvideo').paused", "the theater plays the video at once")
    assert.deepEqual(await playing(), ["tvideo"], "the theater plays it alone")
    assert.ok(await value("document.getElementById('tvideo').currentTime") >= at, "from where the card was")
    assert.deepEqual(await value(`[${card(ids[0])}, ${card(ids[1])}].map((video) => [video.paused, video.readyState])`), [[true, 0], [true, 0]], "the cards let go of their clips")
    assert.ok(await value(`${poster}.offsetWidth > 0`), "the visible poster returns when the theater releases inline players")
    // Played again from its card, a card takes the clip back and the theater pauses.
    await value(`${card(ids[0])}.play()`)
    await until(`${card(ids[0])}.currentTime > 0.3`, "a card plays again after the theater took over")
    assert.deepEqual(await playing(), [ids[0]])
    return session.report
  })
  assert.deepEqual([report.pageErrors, report.consoleErrors], [[], []], "the page reported no errors")
})

test("in a real browser the controls follow the server's home view when it changes, a closed theater stays closed when its answer comes late, and held steps walk on through the takes", { skip: !browser && "no headless Chromium on this machine", timeout: 120000 }, async (t) => {
  const workspace = await emptyWorkspace(t)
  const clip = fileURLToPath(new URL("./fixtures/clip-vp9.mp4", import.meta.url))
  const ids = []
  for (const n of [1, 2, 3]) {
    const id = path.basename((await saveFrames(workspace, [Buffer.from(`take-${n}`)])).files[0], ".png")
    await recordShot(workspace, id, { kind: "video", source: "video", agent: "nurel", file: `takes/${n}.mp4`, clip: await saveClip(workspace, id, clip), plan: { plan: "Harbor", number: 1, camera: "static" }, fps: 12, seconds: "4" })
    ids.push(id)
  }
  const { gallery } = await served(t, workspace)
  const report = await openPage(`http://localhost:${gallery.port}/?t=${gallery.token}`, { browser, width: 1280, height: 800, deadline: Date.now() + 100000 }, async (session) => {
    const value = async (expression) => {
      const reply = await session.page("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true })
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
      return reply.result.value
    }
    const until = (expression, label) => waitFor(() => value(expression), 15000).catch(() => assert.fail(label))
    const pressed = "document.querySelector('#order [aria-pressed=true]').dataset.order"
    assert.deepEqual(await value(`[document.body.dataset.home, ${pressed}]`), ["timeline", "newest"], "no storyboard yet: the timeline")
    const { planStoryboard } = await import("../src/storyboard.js")
    await planStoryboard(workspace, { plan: "Harbor", story: "A chase.", style: "Ink", cast: [], shots: [{ beat: "The pier", start: "A pier", camera: "static", must_see: ["the pier"] }] })
    await value("stale()")
    await until(`document.body.dataset.home === "films" && document.body.dataset.view === "films" && ${pressed} === "films" && !document.body.classList.contains("busy")`, "the server's new home view moves the controls with it")
    // Closed before its answer came, the theater stays closed.
    await value(`openTheater(${JSON.stringify(ids[0])}); closeTheater()`)
    await new Promise((resolve) => setTimeout(resolve, 1000))
    assert.equal(await value("document.getElementById('theater').hidden"), true, "a late answer does not open a closed theater")
    await value(`openTheater(${JSON.stringify(ids[2])})`)
    await until("!document.getElementById('theater').hidden && Boolean(T.info)", "the theater opens")
    const takes = await value("T.info.film.takes")
    await value(`openTheater(${JSON.stringify(takes[0])})`)
    await until(`T.info && T.info.id === ${JSON.stringify(takes[0])}`, "on the first take")
    await value("stepTake(1); stepTake(1)")
    await until(`T.info && T.info.id === ${JSON.stringify(takes[2])}`, "two steps held walk two takes on, not the same one twice")
    await value("closeTheater()")
    return session.report
  })
  assert.deepEqual(report.pageErrors, [], "the page reported no errors")
})

test("in a real browser the header lays out at 1920, 1280, 900 and 390 wide, its filters beside or under the title, none cut off, its checkboxes and arrows the theme's", { skip: !browser && "no headless Chromium on this machine", timeout: 120000 }, async (t) => {
  const workspace = await emptyWorkspace(t)
  await writeShots(workspace, 40, interleavedShots)
  const { themes } = await loadThemes()
  const look = () => ({ theme: themes.get("parchment-map"), themes })
  const { gallery } = await served(t, workspace, { links: { look } })
  const colors = (await webLook(look())).current.colors
  const rgb = (hex) => `rgb(${[1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)).join(", ")})`
  const report = await openPage(`http://localhost:${gallery.port}/?t=${gallery.token}`, { browser, width: 1280, height: 800, deadline: Date.now() + 100000 }, async (session) => {
    const value = async (expression) => {
      const reply = await session.page("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
      return reply.result.value
    }
    for (const [width, height] of [[1920, 1000], [1280, 800], [900, 800], [390, 844]]) {
      await session.page("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false })
      await session.reload()
      await waitFor(() => value("!document.getElementById('filters').hidden && document.fonts.status === 'loaded'"), 15000)
      if (width < 700) await value("document.getElementById('fbtn').click()")
      const layout = await value(`(() => {
        const box = (element) => element.getBoundingClientRect()
        const top = document.getElementById("top"), bar = box(top.querySelector(".bar")), filters = document.getElementById("filters"), area = box(filters)
        const heights = [...filters.querySelectorAll("input[type=search], select, .toggle:not([hidden])")].map((element) => box(element).height)
        return { page: document.documentElement.scrollWidth, sideways: filters.scrollWidth - filters.clientWidth, cut: [...filters.children].filter((element) => box(element).left < 0 || box(element).right > innerWidth + 0.5).length,
          beside: area.top < bar.bottom, under: area.top >= bar.bottom, lefts: [Math.round(bar.left), Math.round(area.left)], afterBar: area.left >= bar.right, spread: Math.max(...heights) - Math.min(...heights),
          position: getComputedStyle(top).position }
      })()`)
      assert.deepEqual([layout.page, layout.sideways, layout.cut], [width, 0, 0], `${width}: nothing wider than the window, no filter scrolled or cut off`)
      assert.ok(layout.spread <= 1, `${width}: the search, dropdowns and toggles stand as tall as each other (${layout.spread}px apart)`)
      if (width === 1920) assert.ok(layout.beside && layout.afterBar, "wide, the filters follow the title on its row")
      else assert.ok(layout.under && layout.lefts[0] === layout.lefts[1], `${width}: the filters wrap under the title, from its left edge (${layout.lefts})`)
      assert.equal(layout.position, width <= 600 ? "static" : "sticky")
    }
    const box = `(() => { const style = getComputedStyle(document.getElementById("latest")); return [style.appearance, style.backgroundColor, style.borderTopColor] })()`
    assert.deepEqual(await value(box), ["none", rgb(colors.bg), rgb(colors.muted)], "an unchecked box is a well of the page's ground in the muted color")
    await value("document.getElementById('latest').click()")
    assert.deepEqual(await value(box), ["none", rgb(colors.primary), rgb(colors.primary)], "a checked box is the primary")
    assert.deepEqual(await value(`(() => { const style = getComputedStyle(document.getElementById("kind")); return [style.appearance, /^linear-gradient/.test(style.backgroundImage)] })()`), ["none", true], "a dropdown's arrow is drawn in the theme")
    return session.report
  })
  assert.deepEqual([report.pageErrors, report.consoleErrors], [[], []], "the page reported no errors")
})

// A key pressed as the reader presses it (CDP Input), so the page's own listeners see it.
const KEY_CODES = { Escape: 27, Enter: 13, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39 }
async function press(session, key) {
  const text = key.length === 1 ? key : key === "Enter" ? "\r" : undefined
  const code = KEY_CODES[key] ?? key.toUpperCase().charCodeAt(0)
  await session.page("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key, text, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code })
  await session.page("Input.dispatchKeyEvent", { type: "keyUp", key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code })
}

function pageValue(session) {
  return async (expression) => {
    const reply = await session.page("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true })
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
    return reply.result.value
  }
}

test("in a real browser the list's keys search, clear, step through and open cards, show their help, leave typing alone, and the live region says what a filter shows", { skip: !browser && "no headless Chromium on this machine", timeout: 120000 }, async (t) => {
  const workspace = await emptyWorkspace(t)
  await writeShots(workspace, 40, interleavedShots)
  const { gallery } = await served(t, workspace)
  const report = await openPage(`http://localhost:${gallery.port}/?t=${gallery.token}`, { browser, width: 1280, height: 800, deadline: Date.now() + 100000 }, async (session) => {
    const value = pageValue(session)
    const until = (expression, label) => waitFor(() => value(expression), 15000).catch(() => assert.fail(label))
    const idle = "!document.body.classList.contains('busy')"
    await until("!document.getElementById('filters').hidden && document.querySelectorAll('main article.shot').length > 2", "the list is drawn")
    const focused = "(document.activeElement && document.activeElement.id) || ''"
    const cards = "[...document.querySelectorAll('main article.shot:not([hidden])')].map((card) => card.id)"
    const ids = await value(cards)
    assert.equal(await value("document.getElementById('live').getAttribute('aria-live')"), "polite")

    await press(session, "/")
    assert.equal(await value(focused), "q", "/ focuses the search")
    await press(session, "j")
    await session.page("Input.insertText", { text: "Shot 3" })
    assert.equal(await value("document.getElementById('q').value"), "jShot 3", "keys typed into the search stay in it")
    await until(`${idle} && document.getElementById('live').textContent === 'Showing ' + document.getElementById('count').textContent && /^Showing \\d+ of /.test(document.getElementById('live').textContent)`, "the live region says how many a search shows")
    await value("document.getElementById('q').value = ''; document.getElementById('q').dispatchEvent(new Event('input'))")
    await until(`${idle} && !/ of /.test(document.getElementById('count').textContent)`, "the search cleared")
    await press(session, "/")
    await session.page("Input.insertText", { text: "Shot 1" })
    await until(`${idle} && / of /.test(document.getElementById('count').textContent)`, "searching")
    await press(session, "Escape")
    assert.equal(await value("document.getElementById('q').value"), "", "Esc clears the search first")
    await until(`${idle} && !/ of /.test(document.getElementById('live').textContent)`, "and the live region says the whole list shows again")
    assert.equal(await value(focused), "q", "the search keeps focus once cleared")
    await press(session, "Escape")
    assert.notEqual(await value(focused), "q", "a second Esc leaves the search")

    await value("scrollTo(0, 0)")
    const listed = await value(cards)
    await press(session, "j")
    assert.equal(await value(focused), listed[0], "j focuses the first card on screen")
    await press(session, "j")
    assert.equal(await value(focused), listed[1], "j moves to the next card")
    await press(session, "ArrowDown")
    assert.equal(await value(focused), listed[2], "arrows move once a card has focus")
    await press(session, "ArrowUp")
    await press(session, "k")
    await press(session, "k")
    assert.equal(await value(focused), listed[0], "k moves back, and stops at the first")
    assert.ok(ids.length > 2)

    await press(session, "Enter")
    await until("!document.getElementById('viewer').hidden", "Enter opens the focused card")
    await press(session, "j")
    await press(session, "Escape")
    await until("document.getElementById('viewer').hidden", "Esc closes the viewer")
    assert.equal(await value("document.querySelectorAll('article.shot:focus').length <= 1"), true)

    await press(session, "?")
    assert.equal(await value("document.getElementById('keyhelp').open"), true, "? shows the shortcuts")
    await press(session, "j")
    await press(session, "Escape")
    assert.equal(await value("document.getElementById('keyhelp').open"), false, "Esc closes them")
    await press(session, "f")
    assert.equal(await value("document.body.classList.contains('fopen')"), false, "f does nothing where the filters already show")

    await value("document.getElementById('kind').value = document.getElementById('kind').options[1].value; document.getElementById('kind').dispatchEvent(new Event('change'))")
    await until(`${idle} && document.getElementById('live').textContent.startsWith('Showing ' + document.getElementById('count').textContent)`, "the live region follows a filter's change")
    assert.match(await value("document.getElementById('fbtn').textContent"), /^Filters \(1\)$/, "the Filters button counts the filters set")
    return session.report
  })
  assert.deepEqual([report.pageErrors, report.consoleErrors], [[], []], "the page reported no errors")
})

test("in a real browser c chooses the focused take, and while the theater is open its own keys win over the list's", { skip: !browser && "no headless Chromium on this machine", timeout: 120000 }, async (t) => {
  const workspace = await emptyWorkspace(t)
  const clip = fileURLToPath(new URL("./fixtures/clip-vp9.mp4", import.meta.url))
  const { planStoryboard } = await import("../src/storyboard.js")
  await planStoryboard(workspace, { plan: "Harbor", story: "A chase.", style: "Ink", cast: [], shots: [{ beat: "The pier", start: "A pier", camera: "static", must_see: ["the pier"] }] })
  for (const n of [1, 2]) {
    const id = path.basename((await saveFrames(workspace, [Buffer.from(`take-${n}`)])).files[0], ".png")
    await recordShot(workspace, id, { kind: "video", source: "video", agent: "nurel", file: `takes/${n}.mp4`, clip: await saveClip(workspace, id, clip), plan: { plan: "Harbor", number: 1, camera: "static" }, fps: 12, seconds: "4" })
  }
  const { gallery } = await served(t, workspace)
  const report = await openPage(`http://localhost:${gallery.port}/?t=${gallery.token}`, { browser, width: 1280, height: 800, deadline: Date.now() + 100000 }, async (session) => {
    const value = pageValue(session)
    const until = (expression, label) => waitFor(() => value(expression), 15000).catch(() => assert.fail(label))
    await until("document.body.dataset.view === 'films' && document.querySelectorAll('main button[data-choose]').length > 0", "the films list with takes to choose")
    const take = await value("document.querySelector('main button[data-choose]').closest('article').id")
    await value(`document.getElementById(${JSON.stringify(take)}).tabIndex = -1; document.getElementById(${JSON.stringify(take)}).focus()`)
    await press(session, "Enter")
    await until("!document.getElementById('theater').hidden", "Enter opens a take in the theater")
    await press(session, "?")
    await press(session, "c")
    assert.equal(await value("document.getElementById('keyhelp').open"), false, "the theater keeps its keys: ? is not the list's")
    await press(session, "Escape")
    await until("document.getElementById('theater').hidden", "Esc closes the theater")
    await value(`document.getElementById(${JSON.stringify(take)}).focus()`)
    await press(session, "c")
    await until(`!document.body.classList.contains('busy') && Boolean(document.getElementById(${JSON.stringify(take)})) && !document.querySelector('#' + ${JSON.stringify(take)} + ' button[data-choose]')`, "c chooses the focused take")
    return session.report
  })
  assert.deepEqual(report.pageErrors, [], "the page reported no errors")
})

test("in a real browser below 700 px the filters fold behind a Filters button (and f), the cards stand in one column and nothing is wider than the window", { skip: !browser && "no headless Chromium on this machine", timeout: 120000 }, async (t) => {
  const workspace = await emptyWorkspace(t)
  await writeShots(workspace, 40, (n) => ({ ...interleavedShots(n), viewport: { width: 390, height: 1900 } }))
  const { gallery } = await served(t, workspace)
  const report = await openPage(`http://localhost:${gallery.port}/?t=${gallery.token}`, { browser, width: 390, height: 844, deadline: Date.now() + 100000 }, async (session) => {
    const value = pageValue(session)
    const until = (expression, label) => waitFor(() => value(expression), 15000).catch(() => assert.fail(label))
    await session.page("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false })
    await session.reload()
    await until("!document.getElementById('filters').hidden && document.querySelectorAll('main article.shot').length > 2", "the list is drawn")
    const shown = (id) => `getComputedStyle(document.getElementById(${JSON.stringify(id)})).display !== 'none'`
    assert.deepEqual(await value(`[${shown("fbtn")}, ${shown("filters")}, document.getElementById('fbtn').getAttribute('aria-expanded')]`), [true, false, "false"], "the filters fold behind their button")
    const lefts = await value("[...new Set([...document.querySelectorAll('main article.shot')].slice(0, 8).map((card) => Math.round(card.getBoundingClientRect().left)))]")
    assert.equal(lefts.length, 1, `one column (${lefts})`)
    const preview = await value(`(() => {
      const image = document.querySelector("main article.shot .lead img")
      return [image.clientHeight, image.closest(".lead").clientHeight, getComputedStyle(image).objectFit]
    })()`)
    assert.ok(preview[0] > 0 && preview[0] < 600, "a tall capture cannot take over several screens")
    assert.deepEqual(preview, [preview[0], preview[0], "contain"], "the whole capture fits inside the preview")
    assert.equal(await value("document.documentElement.scrollWidth"), 390, "nothing wider than the window")
    await press(session, "f")
    assert.deepEqual(await value(`[${shown("filters")}, document.getElementById('fbtn').getAttribute('aria-expanded'), document.activeElement.id]`), [true, "true", "q"], "f opens them, the search focused")
    assert.equal(await value("document.documentElement.scrollWidth"), 390, "opened, still nothing wider than the window")
    await press(session, "Escape")
    await press(session, "Escape")
    assert.deepEqual(await value(`[${shown("filters")}, document.activeElement.id]`), [false, "fbtn"], "Esc leaves the search, then folds the filters, focus back on their button")
    await value("document.getElementById('fbtn').click()")
    assert.equal(await value(shown("filters")), true, "the button opens them too")
    await value("document.getElementById('fbtn').click()")
    const card = await value("document.querySelector('main article.shot:not(.stub)').id")
    await value(`document.getElementById(${JSON.stringify(card)}).tabIndex = -1; document.getElementById(${JSON.stringify(card)}).focus()`)
    await press(session, "Enter")
    await until("!document.getElementById('viewer').hidden", "the viewer opens on a phone")
    const fits = await value("(() => { const r = document.getElementById('viewer').getBoundingClientRect(); return r.width <= innerWidth && r.height <= innerHeight })()")
    assert.equal(fits, true, "and fits the window")
    await press(session, "Escape")
    return session.report
  })
  assert.deepEqual([report.pageErrors, report.consoleErrors], [[], []], "the page reported no errors")
})

async function waitFor(check, timeout = 5000) {
  const started = Date.now()
  const poll = async () => {
    const value = await check()
    if (value) return value
    if (Date.now() - started > timeout) throw new Error("Timed out")
    await new Promise((resolve) => setTimeout(resolve, 20))
    return poll()
  }
  return poll()
}

test("the gallery distinguishes a task preview and a delivery problem from an approved image", async (t) => {
  const workspace = await emptyWorkspace(t)
  await writeShots(workspace, 1, () => ({ source: "agent", agent: "coder-a", recorded: true,
    task: { id: "task-" + "a".repeat(32), title: "Header", state: "running" },
    failedRequests: ["http://localhost:4317/cover.png: expected an asset but received HTML (HTTP 200)."] }))
  const { get } = await served(t, workspace)
  const html = (await get("/")).body.toString()
  assert.match(html, /<span class="pill">Task preview<\/span>/)
  assert.match(html, /<span class="pill t-bad">Asset URL returned HTML<\/span>/)
  assert.doesNotMatch(html, /no problems reported/)
})
