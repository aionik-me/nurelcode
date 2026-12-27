import { test } from "node:test"
import assert from "node:assert/strict"
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, truncate, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { listShots, readShot, shotIndex } from "../src/screenshots.js"
import { playJourney, readJourney } from "../src/play-journey.js"
import { runLimits } from "../src/headless-run.js"
import { runReminder, handoffReminder } from "../src/run-window.js"
import { resolveServe, resolveTesting } from "../src/test-tiers.js"
import { pagePath, serveCheckout } from "../src/serve-checkout.js"
import { testBrowser } from "./fixtures/browser.js"
import { baselineDecision, baselineStatus, integratedPlay, compareRegion, visualRegion } from "../src/visual-baseline.js"
import { runGit } from "../src/team-worktree.js"
import { solidPNG } from "./fixtures/solid-png.js"

const browser = await testBrowser()
const steps = [
  { name: "menu", expect: { visible: ["#play"], state: { mode: "menu" } } },
  { name: "start", actions: [{ type: "click", selector: "#play" }], withinMs: 900, expect: { visible: ["#hud"], hidden: ["#play"], state: { mode: "game" } } },
  { name: "move", actions: [{ type: "press", key: "ArrowRight" }], expect: { delta: { x: [5, 6] } } },
  { name: "restart", actions: [{ type: "press", key: "r" }], expect: { state: { x: 0 } } },
]
async function project(t) {
  const root = await mkdtemp(path.join(tmpdir(), "nurel-journey-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(path.join(root, "test"))
  await writeFile(path.join(root, "package.json"), JSON.stringify({ scripts: { dev: "node serve.cjs", test: "node --test" } }))
  await writeFile(path.join(root, "serve.cjs"), `require("node:http").createServer((req, res) => {
    res.writeHead(200, {"Content-Type":"text/html"})
    res.end(require("node:fs").readFileSync("index.html"))
  }).listen(+process.env.PORT, "127.0.0.1")`)
  return root
}

const menu = `<!doctype html><button id="play">Play</button><div hidden id="hud">Ready</div>
<script>
const state = window.__nurelPlay = { mode: "menu", x: 0 }
play.onclick = () => setTimeout(() => {
  play.hidden = true
  hud.hidden = false
  state.mode = "game"
}, 80)
addEventListener("keydown", e => {
  if (state.mode !== "game") return
  if (e.key === "ArrowRight") state.x += 5
  if (e.key === "r") state.x = 0
  hud.textContent = "Position " + state.x
})
</script>`

test("preview accepts the two local index spellings without permitting other relative or network paths", () => {
  for (const name of ["index.html", "./index.html", "/index.html"]) assert.equal(pagePath(name), "/index.html")
  for (const name of ["./", "../index.html", "//other", "https://other/", "index.html/../"]) assert.throws(() => pagePath(name), /starting with one/)
})

test("journey manifests require real input and measurable outcomes and join a detected full suite", async (t) => {
  const root = await project(t)
  const file = path.join(root, "test/journey.json")
  assert.equal((await resolveTesting(root)).settings.full, "npm test")
  await assert.rejects(playJourney({ directory: root }), /No test\/journey.json/)
  for (const bad of [[steps[0]], [steps[0], steps[0]], [steps[0], { ...steps[1], actions: [{ type: "wait", ms: 1 }] }],
    [steps[0], { ...steps[1], expect: {} }], [steps[0], { ...steps[1], expect: { delta: { x: [1, -1] } } }],
    [steps[0], { ...steps[1], actions: [{ type: "click", selector: "#play", x: 1 }] }], [steps[0], { ...steps[1], expect: { typo: true } }]]) {
    await writeFile(file, JSON.stringify({ version: 1, steps: bad }))
    await assert.rejects(readJourney(root), /journey.json/)
  }
  for (const name of ["url", "query", "path", "journey"]) {
    await writeFile(file, JSON.stringify({ version: 1, steps, [name]: "?journey=1" }))
    await assert.rejects(readJourney(root), /Allowed fields: version, width, height, steps, visualInputs.*normal entry point/)
  }
  await writeFile(file, JSON.stringify({ version: 1, steps }))
  assert.match((await resolveTesting(root)).settings.full, /^npm test && .* testing play$/)
  assert.equal((await resolveTesting(root, { registryTest: "custom" })).settings.full, "custom")
  await rm(file)
  await symlink("../package.json", file)
  await assert.rejects(readJourney(root), /regular project file/)
})

test("journey waits and stable observations must fit the outer deadline before launching", async (t) => {
  const directory = await project(t)
  const route = steps.map((step, index) => index ? {
    ...step, actions: [...step.actions, ...Array.from({ length: 7 }, () => ({ type: "wait", ms: 5000 }))],
  } : step)
  await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, steps: route }))
  await assert.rejects(playJourney({ directory, deadline: Date.now() + 90000 }), /105400 ms for waits and stable observations/)
  await assert.rejects(playJourney({ directory, signal: AbortSignal.abort() }), { name: "AbortError" })
})

test("conditional timeouts reserve an early verification window but only fixed waits can rule out a replay", async (t) => {
  const directory = await project(t)
  await rm(path.join(directory, "package.json"))
  await writeFile(path.join(directory, "index.html"), menu)
  const waits = Array.from({ length: 5 }, () => ({ type: "wait", ms: 5000, until: { mode: "game" } }))
  const route = [steps[0], { ...steps[1], actions: [...steps[1].actions, ...waits, { type: "wait", ms: 100 }] }]
  await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, steps: route }))
  const run = runLimits({ minutes: "10" }, 0)
  const notice = (left) => runReminder({}, directory, run, { tool: "read" }, run.until - left)
  assert.match(await notice(250000), /Verify integrated work now.*300 ms.*25300 ms/)
  assert.match(await notice(75000), /Verify integrated work now/)
  assert.match(await notice(15000), /Finish required checks/)
  assert.match(await notice(250), /cannot fit/)
  await assert.rejects(playJourney({ directory, deadline: Date.now() + 250 }), /at least 300 ms/)
  if (!browser) return t.diagnostic("Browser unavailable for the conditional replay")
  const result = await playJourney({ directory, deadline: Date.now() + 15000 })
  assert.equal(result.passed, true, result.summary)
})

test("a long game gets a verification handoff before polish and a late journey never implies a full replay fits", async (t) => {
  const directory = await project(t)
  const run = runLimits({ minutes: "32" }, 0)
  const state = {}
  const notice = (seconds, tool, args) => runReminder(state, directory, run, { tool, args }, seconds * 1000)
  assert.match(await notice(400, "workflow_plan_set"), /1520 s left/)
  assert.equal(await notice(402, "workflow_plan_set"), undefined)
  assert.equal(await notice(1228, "write", { filePath: "index.html" }), undefined)
  assert.match(await notice(1317, "edit"), /603 s left.*Verify integrated work now/)
  assert.equal(await notice(1751, "workflow_app_view"), undefined)
  const route = [steps[0], ...Array.from({ length: 14 }, (_, i) => ({ ...steps[2], name: `move ${i}`,
    actions: [...steps[2].actions, { type: "wait", ms: 5000 }, { type: "wait", ms: i ? 2600 : 3100 }] }))]
  await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, steps: route }))
  assert.match(await notice(1819, "bash", { command: "cat > test/journey.json" }), /101 s left.*15-step journey.*108400 ms.*cannot fit/)
  assert.equal(await notice(1824, "edit"), undefined)
  const existing = {}
  assert.match(await runReminder(existing, directory, run, { tool: "write" }, 1228000), /108400 ms.*nurelcode testing play/)
  assert.match(await runReminder(existing, directory, run, { tool: "read" }, 1732000), /Finish required checks/)
  assert.equal(await runReminder(existing, directory, run, { tool: "edit" }, 1733000), undefined)
  assert.equal(await runReminder({}, directory, run, { tool: "read" }, run.until), undefined)
})

test("a fresh browser gets from menu to movement and restart, recording the actual checkpoints", { skip: !browser }, async (t) => {
  const directory = await project(t)
  await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, steps }))
  await writeFile(path.join(directory, "index.html"), menu)
  const result = await playJourney({ directory })
  assert.equal(result.passed, true, JSON.stringify(result))
  assert.deepEqual(result.steps.map((item) => item.observed.state.x), [undefined, undefined, 5, 0])
  assert.match(result.warning, /Camera-relative movement unverified for move/)
  assert.equal(result.frames.length, 4)
  assert.match(result.cite, /^screens: view-/)
  const saved = JSON.parse(await readFile(path.join(directory, result.frames[0].replace(/\.png$/, ".json")), "utf8"))
  assert.equal(saved.journey.manifest, result.manifest)
  assert.deepEqual(saved.labels, ["menu", "start", "move", "restart"])
  assert.equal(saved.frames.length, 4)
})

test("the gallery shows checkpoints during play and retains the same unverified shot on cancellation", { skip: !browser }, async (t) => {
  const directory = await project(t)
  await rm(path.join(directory, "package.json"))
  await writeFile(path.join(directory, "index.html"), menu)
  const slow = { ...steps[2], actions: [{ type: "wait", ms: 5000 }, ...steps[2].actions] }
  await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, steps: [steps[0], steps[1], slow] }))
  const controller = new AbortController()
  const run = playJourney({ directory, context: { title: "Unreviewed draft" }, signal: controller.signal })
  const end = Date.now() + 15000
  const preview = await Promise.race([run, (async () => {
    while (Date.now() < end) {
      const [shot] = await listShots(directory)
      if (shot?.frames.length === 2) return shot
      await setTimeout(25)
    }
  })()])
  controller.abort()
  await assert.rejects(run, { name: "AbortError" })
  assert.equal(preview.pending, true)
  assert.equal(preview.recorded, false)
  assert.equal(preview.journey.passed, undefined)
  assert.deepEqual(preview.labels, ["menu", "start"])
  assert.match(preview.description, /Unverified.*2\/3/)
  const final = await readShot(directory, preview.id)
  assert.equal(final.title, "Unreviewed draft")
  assert.equal(final.journey.interrupted, true)
  assert.equal(final.journey.passed, false)
  assert.equal(final.pending, undefined)
  assert.equal(final.recorded, true)
  assert.deepEqual(final.frames, preview.frames)
  assert.deepEqual((await shotIndex(directory)).ids, [preview.id])
  assert.equal((await readdir(path.join(directory, ".nurel/screenshots"))).length, 3)
})

test("failed inspection after capture finalizes existing evidence without a successful verdict", { skip: !browser }, async (t) => {
  const directory = await project(t)
  await rm(path.join(directory, "package.json"))
  await writeFile(path.join(directory, "index.html"), menu)
  await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, steps: steps.slice(0, 2) }))
  await assert.rejects(playJourney({ directory, inspect: async () => {
    const [shot] = await listShots(directory)
    assert.equal(shot.pending, true)
    assert.equal(shot.journey.passed, undefined)
    throw new Error("Review unavailable")
  } }), /Review unavailable/)
  const [shot] = await listShots(directory)
  assert.equal(shot.journey.passed, false)
  assert.equal(shot.journey.interrupted, true)
  assert.equal(shot.pending, undefined)
  assert.equal(shot.frames.length, 2)
})

test("a self-contained game replays without a command or a trusted testing file", { skip: !browser }, async (t) => {
  const directory = await project(t)
  await rm(path.join(directory, "package.json"))
  await writeFile(path.join(directory, "index.html"), menu)
  await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, steps }))
  const result = await playJourney({ directory })
  assert.equal(result.passed, true, result.summary)
  assert.deepEqual(result.steps.map((item) => item.observed.state.x), [undefined, undefined, 5, 0])
})

test("the built-in preview replays a game with direct sibling scripts and styles", { skip: !browser }, async (t) => {
  const directory = await project(t)
  await rm(path.join(directory, "package.json"))
  const page = menu.replace(/<script>[\s\S]*<\/script>/, '<link href="./game.css" rel="stylesheet"><script defer src="rank.js"></script>')
  await writeFile(path.join(directory, "index.html"), page.replace("<button", '<button style="opacity:0"'))
  await writeFile(path.join(directory, "rank.js"), menu.split("<script>")[1].split("</script>")[0])
  await writeFile(path.join(directory, "game.css"), "#play { opacity:1 !important }")
  await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, steps }))
  const result = await playJourney({ directory })
  assert.equal(result.passed, true, result.summary)
  assert.deepEqual(result.steps.map((item) => item.observed.state.x), [undefined, undefined, 5, 0])
})

test("a browser game can draw declared art without embedding image data in the source", { skip: !browser }, async (t) => {
  const directory = await project(t)
  await rm(path.join(directory, "package.json"))
  await writeFile(path.join(directory, "pilot.png"), solidPNG(24, 32, [80, 90, 100]))
  await writeFile(path.join(directory, "sea.png"), solidPNG(48, 32, [12, 52, 94]))
  await writeFile(path.join(directory, "index.html"), `<!doctype html>
    <link rel="preload" as="image" href="./sea.png"><img id="pilot" src="pilot.png"><canvas id="scene"></canvas>
    <script>
    const sea = new Image()
    sea.src = "sea.png"
    Promise.all([sea.decode(), pilot.decode()]).then(() => {
      const ctx = scene.getContext("2d")
      ctx.drawImage(sea, 0, 0)
      const state = window.__nurelPlay = { water: ctx.getImageData(2, 2, 1, 1).data[2] }
      scene.onclick = () => {
        ctx.drawImage(pilot, 12, 0)
        state.pilot = ctx.getImageData(14, 2, 1, 1).data[2]
      }
    })
    </script>`)
  await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1,
    steps: [{ name: "scene", expect: { state: { water: 94 } } },
      { name: "draw", actions: [{ type: "click", selector: "#scene" }], expect: { state: { pilot: 100 } } }] }))
  const result = await playJourney({ directory })
  assert.equal(result.passed, true, result.summary)
})

test("art preview keeps unreferenced files private and checks image type", async (t) => {
  const directory = await project(t)
  await rm(path.join(directory, "package.json"))
  const image = solidPNG(16, 16, [22, 33, 44])
  for (const name of ["sky.png", "wrong.webp", "portrait.png", "script.png", "data.png", "sample.png"])
    await writeFile(path.join(directory, name), image)
  await symlink("sample.png", path.join(directory, "alias.png"))
  const page = path.join(directory, "index.html")
  await writeFile(page, `<img src="sky.png"><img src="alias.png"><img data-src="data.png"><img src="hidden.js">
    <script src="script.png"></script><link rel="preload" as="script" href="portrait.png">`)
  await writeFile(path.join(directory, "hidden.js"), "void 0")
  const options = { directory, serve: await resolveServe(directory), deadline: Date.now() + 10000 }
  const served = await serveCheckout(options, async (base) => {
    const response = await fetch(base + "/sky.png")
    assert.equal(response.headers.get("content-type"), "image/png")
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), image)
    for (const name of ["alias.png", "data.png", "hidden.js", "portrait.png", "script.png", "sample.png"])
      assert.equal((await fetch(base + "/" + name)).status, 404, name)
  })
  assert.ifError(served.error)
  await writeFile(page, '<img src="wrong.webp">')
  assert.match((await serveCheckout(options, assert.fail)).error.message, /wrong.webp.*format/)
})

test("static links snapshot plain siblings only and preserve browser isolation", async (t) => {
  const directory = await project(t)
  await rm(path.join(directory, "package.json"))
  const save = (file, text) => writeFile(path.join(directory, file), text)
  const privateFiles = ["unlisted.js", ".private.js", "quoted.js", "comment.js", "data.js", "inline.js", "absolute.js", "wrong.css", "nested.js"]
  for (const file of [...privateFiles, "rank.js", "module.mjs", "game.css", "target.js"]) await save(file, file)
  await symlink("target.js", path.join(directory, "symlink.js"))
  await link(path.join(directory, "target.js"), path.join(directory, "hardlink.js"))
  await save("index.html", `<!doctype html>
    <script src="./rank.js"></script><script type=module src='module.mjs'></script>
    <link href="game.css" rel="stylesheet">
    <script src="symlink.js"></script><script src="hardlink.js"></script>
    <script src=".private.js"></script><script src="/absolute.js"></script>
    <script src="src/nested.js"></script><script src="wrong.css"></script>
    <script data-src="data.js"></script><div title='<script src="quoted.js">'></div>
    <!-- <script src="comment.js"></script> -->
    <script>const inert = '<script src="inline.js">'</script>`)
  const options = { directory, serve: await resolveServe(directory), deadline: Date.now() + 10000 }
  const served = await serveCheckout(options, async (base) => {
    await save("rank.js", "replaced")
    for (const name of ["rank.js", "module.mjs", "game.css"]) {
      const response = await fetch(base + "/" + name)
      assert.equal(await response.text(), name)
      assert.match(response.headers.get("content-type"), name.endsWith(".css") ? /^text\/css/ : /^text\/javascript/)
      assert.equal(response.headers.get("cross-origin-resource-policy"), "same-origin")
      assert.equal(response.headers.get("access-control-allow-origin"), null)
      assert.equal(response.headers.get("x-content-type-options"), "nosniff")
    }
    for (const name of [...privateFiles, "symlink.js", "hardlink.js", "target.js", "src/nested.js", "%72ank.js"])
      assert.equal((await fetch(base + "/" + name)).status, 404, name)
  })
  assert.ifError(served.error)
  await save("rank.js", "window.__nurelPlay = { hidden: navigator.webdriver }")
  assert.match((await serveCheckout(options, assert.fail)).error.message, /Normal play is unverified/)
  await truncate(path.join(directory, "rank.js"), 32 * 1024 * 1024)
  assert.match((await serveCheckout(options, assert.fail)).error.message, /32 MiB/)
})

test("the loopback preview serves only the opened index, respects opt-outs and closes on failure", async (t) => {
  const directory = await project(t)
  const file = path.join(directory, "index.html")
  await writeFile(file, menu)
  assert.equal((await resolveServe(directory)).command, "npm run dev")
  await rm(path.join(directory, "package.json"))
  await mkdir(path.join(directory, ".nurel"))
  const settings = path.join(directory, ".nurel/testing.json")
  await writeFile(settings, JSON.stringify({ serve: null }))
  assert.ok(!(await resolveServe(directory)).staticIndex)
  await rm(settings)
  const serve = await resolveServe(directory)
  assert.equal(serve.staticIndex, true)
  const served = await serveCheckout({ directory, serve, deadline: Date.now() + 10000 }, async (base) => {
    assert.equal(new URL(base).hostname, "127.0.0.1")
    assert.equal(await (await fetch(base)).text(), menu)
    await writeFile(file, "new index")
    assert.equal(await (await fetch(base + "/index.html?time=3")).text(), menu)
    for (const name of ["/.nurel/testing.json", "/%2e%2e/serve.cjs", "/index.html/extra", "/.env", "/other.html", "/serve.cjs"])
      assert.equal((await fetch(base + name)).status, 404, name)
    assert.equal((await fetch(base, { method: "POST" })).status, 404)
    return base
  })
  assert.ifError(served.error)
  await assert.rejects(fetch(served.value))
  const failed = await serveCheckout({ directory, serve, deadline: Date.now() + 10000 }, async (base) => { throw new Error(base) })
  assert.match(failed.error.message, /^http:\/\/127\.0\.0\.1:/)
  await assert.rejects(fetch(failed.error.message))
  for (const replace of [symlink, link]) {
    await rm(file)
    await replace(path.join(directory, "serve.cjs"), file)
    assert.ok(!(await resolveServe(directory)).staticIndex)
    const stale = await serveCheckout({ directory, serve, deadline: Date.now() + 10000 }, assert.fail)
    assert.match(stale.error.message, /regular/)
  }
})

test("an inline play probe that detects automation cannot qualify ordinary gameplay", { skip: !browser }, async (t) => {
  const directory = await project(t)
  await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, steps }))
  for (const flag of ["navigator.webdriver", "/HeadlessChrome/.test(navigator.userAgent)"]) {
    await writeFile(path.join(directory, "index.html"), menu.replace("const state =", `const automated = ${flag}; const state =`))
    const result = await playJourney({ directory })
    assert.equal(result.passed, false)
    assert.match(result.summary, /Normal play is unverified/)
    assert.equal(result.frames.length, 1)
  }
  await writeFile(path.join(directory, "index.html"), menu + "<script>if (!navigator.webdriver) document.title='Production'</script>")
  assert.equal((await playJourney({ directory })).passed, true)
})

test("a broken, disabled or obscured Play button never reaches movement", { skip: !browser }, async (t) => {
  const directory = await project(t)
  await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, steps }))
  for (const [html, expected] of [[menu.replace("play.onclick", "play.onblur"), /#hud to be visible/],
    [menu.replace("<button", "<button disabled"), /disabled/],
    [menu + '<div style="position:fixed;inset:0"></div>', /covered/],
    [menu.replace("play.hidden = true", 'throw Error("failed to start")'), /failed to start/]]) {
    await writeFile(path.join(directory, "index.html"), html)
    const result = await playJourney({ directory })
    assert.equal(result.passed, false)
    assert.match(result.summary, expected)
    assert.equal(result.frames.length, 2)
    assert.deepEqual(result.remaining, ["move", "restart"])
  }
})

test("a cleared result must be observed as an empty string, not a missing signal", { skip: !browser }, async (t) => {
  const directory = await project(t)
  const start = { ...steps[1], expect: { state: { result: "" } } }
  await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, steps: [steps[0], start] }))
  for (const reset of ['state.result = ""', 'delete state.result']) {
    await writeFile(path.join(directory, "index.html"), menu.replace('x: 0', 'x: 0, result: "lost"').replace('state.mode = "game"', reset))
    const result = await playJourney({ directory })
    assert.equal(result.passed, reset.startsWith("state"), result.summary)
    if (!result.passed) assert.match(result.summary, /no measurement/)
  }
})

test("state before input, missing signals and a frozen display cannot prove a working control", { skip: !browser }, async (t) => {
  const directory = await project(t)
  const action = [{ type: "press", key: "Enter" }]
  for (const [expect, reason] of [[{ state: { mode: "menu" } }, /Already satisfied/],
    [{ delta: { missing: [1, 2] } }, /no measurement/], [{ state: { flag: true } }, /No rendered change/]]) {
    await writeFile(path.join(directory, "index.html"), menu + "<script>onkeydown = () => state.flag = true</script>")
    await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1,
      steps: [steps[0], { name: "enter", actions: action, expect, withinMs: 500 }] }))
    const result = await playJourney({ directory })
    assert.equal(result.passed, false)
    assert.match(result.summary, reason)
  }
})

test("a working menu cannot hide a frozen game, reversed movement or a transient result", { skip: !browser }, async (t) => {
  const directory = await project(t)
  const move = { ...steps[2], withinMs: 650, stableMs: 150 }
  await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, steps: [steps[0], steps[1], move, steps[3]] }))
  for (const [html, reason] of [
    [menu.replace("hud.textContent =", "const unused ="), /No rendered change/],
    [menu.replace("state.x += 5", "state.x -= 5"), /observed -5/],
    [menu.replace("state.x += 5", "{ state.x += 5; setTimeout(() => state.x = 0, 60) }"), /observed 0/],
  ]) {
    await writeFile(path.join(directory, "index.html"), html)
    const result = await playJourney({ directory })
    assert.equal(result.passed, false)
    assert.match(result.summary, reason)
    assert.equal(result.steps.at(-1).name, "move")
    assert.deepEqual(result.remaining, ["restart"])
  }
})

test("a bad selector keeps the diagnostic frame and a leading wait cannot take credit for an automatic change", { skip: !browser }, async (t) => {
  const directory = await project(t)
  for (const [actions, reason] of [
    [[{ type: "click", selector: "[" }], /Cannot observe/],
    [[{ type: "wait", ms: 600 }, { type: "press", key: "Enter" }], /Already satisfied/],
  ]) {
    await writeFile(path.join(directory, "index.html"), actions[0].type === "wait" ? menu + "<script>setTimeout(() => state.ready = true, 350)</script>" : menu)
    await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1,
      steps: [steps[0], { name: "enter", actions, expect: { state: { ready: true } }, withinMs: 600 }] }))
    const result = await playJourney({ directory })
    assert.match(result.summary, reason)
    assert.equal(result.frames.length, 2)
  }
})

test("a screen measurement needs input, a state or visibility change, a marker and bounded axes", async (t) => {
  const directory = await project(t)
  const screen = { color: "#19d1b5", dy: [-0.3, -0.2] }
  for (const bad of [null, {}, { ...screen, color: "green" }, { ...screen, x: 0 }, { ...screen, dx: [-2, 0] },
    { ...screen, dy: [1, -1] }, { ...screen, dy: null }, { color: screen.color }]) {
    const expect = { ...steps[1].expect, screen: bad }
    await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, steps: [steps[0], { ...steps[1], expect }] }))
    await assert.rejects(readJourney(directory), /journey.json/)
  }
  for (const invalid of [[{ ...steps[0], expect: { ...steps[0].expect, screen } }, steps[1]], [steps[0], { ...steps[1], expect: { screen } }]]) {
    await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, steps: invalid }))
    await assert.rejects(readJourney(directory), /journey.json/)
  }
})

test("an elevator can report the correct floor while moving the wrong way or disappearing", { skip: !browser }, async (t) => {
  const directory = await project(t)
  const screen = { color: "#19d1b5", dx: [0, 0], dy: [-0.25, -0.25] }
  const journey = [{ name: "lobby", expect: { state: { floor: 0 } } },
    { name: "up", actions: [{ type: "press", key: "ArrowUp" }], expect: { delta: { floor: [1, 1] }, screen } }]
  await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, steps: journey }))
  for (const top of [25, 75, 150]) {
    await writeFile(path.join(directory, "index.html"), `<!doctype html>
      <div id="lift" style="position:absolute;top:50vh;left:25vw;width:20px;height:20px;background:#19d1b5"></div>
      <script>window.__nurelPlay = { floor: 0 }
      addEventListener("keydown", e => { if (e.key === "ArrowUp") {
        window.__nurelPlay.floor++
        lift.style.top = "${top}vh"
      } })</script>`)
    const result = await playJourney({ directory })
    assert.equal(result.steps[1].observed.state.floor, 1)
    assert.equal(result.passed, top === 25, result.summary)
    if (top === 150) assert.match(result.summary, /After input, cannot locate/)
    if (top === 75) assert.match(result.summary, /screen dy .*observed 0.2500/)
    if (top === 25) assert.equal(result.steps[1].screen.dy, -0.25)
  }
})

test("camera-relative input, model facing, destination and clearance are independent evidence", { skip: !browser }, async (t) => {
  const directory = await project(t)
  const travel = { position: ["x", "z"], direction: "right", right: ["rx", "rz"], distance: [4, 6],
    front: ["fx", "fz"], facing: "along", destination: [-5, 0], radius: 0.25 }
  const clearance = { samples: "route", count: 3, range: [0.1, 30] }
  const html = `<!doctype html><p>Ready</p><script>
    const state = window.__nurelPlay = {x:0,z:0,rx:-2,rz:0,fx:-1,fz:0,route:[[1,-2.6],[0,-2.6],[5,-2.6]]}
    onkeydown = event => {
      state.x += event.key === "ArrowRight" ? -5 : 5
      state.rx *= -1
      document.querySelector("p").textContent = "Moving " + state.x
    }
  </script>`
  const run = async (page, motion = travel, extra = {}) => {
    await writeFile(path.join(directory, "index.html"), page)
    await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, steps: [
      { name: "ready", withinMs: 450, expect: { visible: ["p"], clearance } },
      { name: "turn", withinMs: 450, actions: [{ type: "press", key: "ArrowRight" }], expect: { travel: motion, ...extra } },
    ] }))
    return playJourney({ directory })
  }
  const good = await run(html)
  assert.equal(good.passed, true, good.summary)
  assert.deepEqual(good.steps[1].observed.travel, { distance: 5, alignment: 1, remaining: 0 })
  assert.deepEqual(good.steps[0].observed.clearance, { min: 2.6, minIndex: 1, max: 7.6, maxIndex: 2, count: 3 })
  assert.equal(good.warning, undefined)
  const reversed = await run(html.replace("? -5 : 5", "? 5 : -5"), travel, { delta: { x: [4, 6] } })
  assert.equal(reversed.passed, false)
  assert.match(reversed.summary, /right travel.*observed -5/)
  assert.match((await run(html.replace("fx:-1", "fx:1"))).summary, /facing along.*-1/)
  assert.match((await run(html, { ...travel, destination: [-7, 0] })).summary, /Missed destination by 2/)
  assert.match((await run(html.replace("rx:-2", "rx:0"))).summary, /zero right axis/)
  assert.match((await run(html.replace("[0,-2.6]", "[-3.8,-2.6]"))).summary, /clearance.*-1.*route\[1\]/)
  assert.match((await run(html.replace("[0,-2.6],", ""))).summary, /Expected 3 clearance pairs/)
  await assert.rejects(run(html, { ...travel, distance: [-5, 0] }), /positive projected distance/)
  await assert.rejects(run(html, { ...travel, right: ["rx"] }), /components/)
  await assert.rejects(run(html, { ...travel, direction: "diagonal" }), /travel direction/)
})

test("protected regions measure changes against the approved tolerance and reject invalid bounds", () => {
  const viewport = { width: 8, height: 8 }
  const keep = "title contrast"
  const rule = visualRegion({ keep, region: [1, 1, 4, 3], tolerance: 4, maxChanged: 0.1 }, 8, 8)
  const src = solidPNG(8, 8, [3, 4, 5])
  assert.equal(compareRegion(src, solidPNG(8, 8, [7, 4, 5]), rule, viewport).passed, true)
  assert.deepEqual(compareRegion(src, solidPNG(8, 8, [8, 4, 5]), rule, viewport),
    { passed: false, changed: 12, pixels: 12, bounds: [1, 1, 4, 3] })
  for (const bad of [{ region: [5, 5, 4, 3] }, { maxChanged: 1 }, { tolerance: -1 }, { unknown: true }])
    assert.throws(() => visualRegion({ keep, ...bad }, 8, 8, "a"), /visual needs/)
})

test("approved regions persist across clean merges, ignore unrelated changes and cannot silently drift", { skip: !browser, timeout: 90000 }, async (t) => {
  const root = await project(t)
  const state = await mkdtemp(path.join(tmpdir(), "nurel-approved-"))
  t.after(() => rm(state, { recursive: true, force: true }))
  const env = { ...process.env, XDG_STATE_HOME: state }
  const git = (...args) => runGit(root, args)
  const commit = async (file, data) => {
    await writeFile(path.join(root, file), data)
    await git("add", "--", file)
    await git("commit", "-qm", file)
    return (await git("rev-parse", "HEAD")).toString().trim()
  }
  await git("init", "-q", "-b", "main")
  await git("config", "user.email", "test@example.invalid")
  await git("config", "user.name", "Test")
  const manifest = { version: 1, width: 640, height: 400, visualInputs: ["index.html", "serve.cjs"], steps: [
    { ...steps[0], visual: { keep: "blue header", region: [200, 10, 160, 50] } }, steps[1]] }
  const page = (color, extra = "") => menu + `<div style="position:absolute;left:200px;top:10px;width:160px;height:50px;background:${color}"></div>${extra}`
  await git("add", "package.json", "serve.cjs")
  await commit("test/journey.json", JSON.stringify({ ...manifest, visualInputs: ["indez.html", "serve.cjs"] }))
  await assert.rejects(integratedPlay(root, { env }), /No tracked files match visualInputs: indez.html/)
  await commit("test/journey.json", JSON.stringify(manifest))
  await commit("index.html", page("blue"))
  assert.equal(await integratedPlay(root, { automatic: true, env }), undefined)
  const first = await integratedPlay(root, { env })
  assert.ok(first.passed, first.summary)
  assert.equal(await baselineStatus(root, env), undefined)
  await assert.rejects(baselineDecision(root, "other", env), /latest successful/)
  await baselineDecision(root, first.visual.id, env)
  await rm(path.join(root, ".nurel/screenshots"), { recursive: true })
  const check = async (commit) => integratedPlay(root, { automatic: true, commit, env })
  assert.equal((await check(await commit("notes.txt", "not rendered"))).id, first.visual.id)
  const good = await commit("index.html", page("blue", "<p>New content</p>"))
  assert.equal((await baselineStatus(root, env)).passed, false)
  assert.equal(await integratedPlay(root, { automatic: true, env, idle: async () => false }), undefined)
  const fresh = await check(good)
  assert.ok(fresh.passed, fresh.summary)
  assert.notEqual(fresh.visual.id, first.visual.id)
  const broken = await commit("index.html", page("red"))
  assert.equal(await check(good), undefined)
  const failed = await check(broken)
  assert.equal(failed.passed, false)
  assert.equal(failed.visual.checks[0].changed, 8000)
  const view = failed.visual.checks[0].comparison
  const sidecar = JSON.parse(await readFile(path.join(root, ".nurel/screenshots", view + ".json")))
  assert.deepEqual(sidecar.labels, ["Approved", "Integrated"])
  const shot = JSON.parse(await readFile(path.join(root, ".nurel/screenshots", failed.visual.id + ".json")))
  assert.equal(shot.journey.passed, false)
  assert.ok(shot.warning.includes(view))
  assert.equal((await check(broken)).id, failed.visual.id)
  assert.equal((await baselineStatus(root, env)).approved, first.visual.id)
  const draft = await integratedPlay(root, { env })
  assert.equal(draft.passed, false)
  const fixed = await commit("index.html", page("blue"))
  await assert.rejects(baselineDecision(root, draft.visual.id, env), /Stale/)
  assert.ok((await check(fixed)).passed)
  await commit("test/journey.json", JSON.stringify({ ...manifest, width: 720 }))
  await assert.rejects(integratedPlay(root, { automatic: true, env }), /configuration changed/)
  assert.equal((await baselineStatus(root, env)).passed, false)
  const newDraft = await integratedPlay(root, { env })
  assert.equal(newDraft.passed, false)
  await baselineDecision(root, newDraft.visual.id, env)
  const updated = await baselineStatus(root, env)
  assert.equal(updated.passed, true)
  await writeFile(updated.frames[0].path, "corrupt")
  await assert.rejects(baselineStatus(root, env), /changed on disk/)
  await baselineDecision(root, "clear", env)
  assert.equal(await baselineStatus(root, env), undefined)
})

test("a multi-turn journey keeps earlier input and records each shot in order", { skip: !browser }, async (t) => {
  const directory = await project(t)
  await writeFile(path.join(directory, "index.html"), menu)
  const turns = Array.from({ length: 16 }, (_, index) => ({ ...steps[2], name: `turn ${index + 1}` }))
  const route = [...steps.slice(0, 2), ...turns, steps[3]]
  await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, steps: route }))
  const result = await playJourney({ directory })
  assert.equal(result.passed, true, result.summary)
  assert.equal(result.steps.at(-2).observed.state.x, 80)
  assert.equal(result.frames.length, route.length)
  for (const index of [0, 8, 16]) {
    const shot = JSON.parse(await readFile(path.join(directory, result.frames[index].replace(/\.png$/, ".json")), "utf8"))
    assert.ok(result.cite.includes(shot.id))
    assert.deepEqual(shot.labels, route.slice(index, index + 8).map((step) => step.name))
    assert.equal(shot.frames.length, shot.labels.length)
  }
})

test("clearPoint needs a positive checkpoint and either a selector or an in-bounds viewport point", async (t) => {
  const directory = await project(t)
  const file = path.join(directory, "test/journey.json")
  const save = (expect) => writeFile(file, JSON.stringify({ version: 1, steps: [steps[0], { ...steps[1], expect }] }))
  const check = { target: "#dot", obstacle: "#panel" }
  await save({ clearPoint: check })
  await assert.rejects(readJourney(directory), /observable expectations/)
  for (const clearPoint of [{ ...check, point: [0, 1] }, { target: "x" }, { ...check, margin: -1 }, { ...check, target: "" },
    { obstacle: "#panel", point: [0, 800] }, { obstacle: "#panel", point: [4] }, { ...check, fake: true }]) {
    await save({ ...steps[1].expect, clearPoint })
    await assert.rejects(readJourney(directory), /clearPoint|unknown field/)
  }
})

test("clearPoint measures transformed HUD geometry after phone input and preserves the failed frame", { skip: !browser }, async (t) => {
  const directory = await project(t)
  await writeFile(path.join(directory, "index.html"), `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
    <button id="play" onclick="hud.hidden=false">Play</button>
    <div hidden id="hud" style="position:fixed;left:190px;top:417px;width:10px;height:10px;background:red"></div>
    <div id="panel" aria-hidden="true" style="position:fixed;left:145px;top:372px;width:100px;height:100px;
      transform:rotate(45deg);background:#345;pointer-events:none"></div>`)
  await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, width: 390, height: 844, steps: [
    { name: "menu", expect: { visible: ["#play"], clearPoint: { point: [245, 472], obstacle: "#panel", margin: 20 } } },
    { name: "aim", actions: [{ type: "tap", selector: "#play" }], expect: { visible: ["#hud"], clearPoint: { target: "#hud", obstacle: "#panel" } } },
  ] }))
  const result = await playJourney({ directory })
  assert.equal(result.passed, false)
  assert.equal(result.steps[0].clearPoint.distance, 20.71)
  assert.deepEqual(result.steps[1].clearPoint.point, [195, 422])
  assert.equal(result.steps[1].clearPoint.distance, -50)
  assert.equal(result.steps[1].frame, 2)
  assert.match(result.summary, /aim failed.*outside #panel/)
})

test("clearPoint enforces the pixel margin and refuses ambiguous, invisible and canvas geometry", { skip: !browser }, async (t) => {
  const { openPage } = await import("../src/app-view.js")
  const { measureClearPoint } = await import("../src/point-clearance.js")
  const directory = await project(t)
  await writeFile(path.join(directory, "index.html"), `<!doctype html><canvas></canvas><b>one</b><b>two</b>
    <div style="opacity:0"><i>three</i></div><div hidden>four</div><em style="position:absolute;top:900px">five</em>
    <button style="position:absolute;left:100px;top:100px;width:80px;height:60px">Save</button>`)
  const options = { directory, serve: await resolveServe(directory), deadline: Date.now() + 20000 }
  const viewport = { width: 640, height: 480 }
  const served = await serveCheckout(options, (url) => openPage(url + "/", { browser, ...viewport, deadline: options.deadline }, async ({ page }) => {
    const measure = (check) => measureClearPoint(page, { point: [94, 120], obstacle: "button", ...check }, viewport)
    for (const obstacle of ["canvas", "b", "i", "[hidden]", "em", "#gone", "["])
      assert.match((await measure({ obstacle })).problem, /Cannot measure/)
    assert.match((await measure({ margin: 7 })).problem, /Measured 6px/)
    assert.equal((await measure({ margin: 6 })).problem, undefined)
    assert.match((await measure({ point: [100, 120] })).problem, /outside button/)
  }))
  assert.ifError(served.error)
})

test("tap journeys send trusted touch events through selectors and canvas coordinates", { skip: !browser }, async (t) => {
  const directory = await project(t)
  const manifest = path.join(directory, "test/journey.json")
  await writeFile(path.join(directory, "index.html"), `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
    <button id="play" style="width:110px;height:60px">Play</button>
    <script>
      const state = window.__nurelPlay = { taps: 0, live: navigator.maxTouchPoints > 0 }
      play.ontouchstart = e => { if (e.isTrusted && e.touches.length === 1) play.textContent = "Taps " + (++state.taps) }
    </script>`)
  const route = (type, x) => writeFile(manifest, JSON.stringify({ version: 1, width: 390, height: 844, steps: [
    { name: "launch", expect: { visible: ["#play"] } },
    { name: "enter", actions: [{ type, selector: "#play" }], withinMs: 450, expect: { state: { taps: 1, live: true } } },
    { name: "again", actions: [{ type: "tap", x, y: 20 }], withinMs: 450, expect: { state: { taps: 2 } } },
  ] }))
  await route("tap", 390)
  await assert.rejects(readJourney(directory), /inside the viewport/)
  await route("click", 30)
  assert.equal((await playJourney({ directory })).passed, false)
  await route("tap", 30)
  const result = await playJourney({ directory })
  assert.equal(result.passed, true, result.summary)
})

test("a phone journey scrolls to a reachable button and never credits the scroll as a click", { skip: !browser }, async (t) => {
  const directory = await project(t)
  const file = path.join(directory, "index.html")
  const route = [{ name: "launch", expect: { visible: ["h1"] } }, {
    name: "enter", actions: [{ type: "click", selector: "#enter" }], expect: { visible: ["#done"] },
  }]
  await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, width: 390, height: 844, steps: route }))
  const html = '<!doctype html><h1>Map</h1><div style="height:1200px"></div><button id="enter" onclick="done.hidden=false">Enter</button><span id="done" hidden>Mission</span><div style="height:600px"></div>'
  await writeFile(file, html)
  const play = await playJourney({ directory })
  assert.equal(play.passed, true, play.summary)
  await writeFile(file, html.replace("onclick", "data-unused").replace(" hidden", ""))
  assert.match((await playJourney({ directory })).summary, /Already satisfied before input/)
  await writeFile(file, html + "<style>body{overflow:hidden}</style>")
  assert.match((await playJourney({ directory })).summary, /matched 0 visible/)
})

test("phone journey reports undersized labels in both menu and gameplay as advisory", { skip: !browser }, async (t) => {
  const directory = await project(t)
  await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, width: 390, height: 844, steps: steps.slice(0, 2) }))
  await writeFile(path.join(directory, "index.html"), menu + "<style>#play{font-size:10px}#hud{font-size:7px}</style>")
  const result = await playJourney({ directory })
  assert.equal(result.passed, true)
  assert.match(result.warning, /small phone text.*#play at 10px.*#hud at 7px/)
})

test("a working route still reports adjacent controls that steal each other's taps", { skip: !browser }, async (t) => {
  const directory = await project(t)
  await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, width: 390, height: 844, steps: steps.slice(0, 2) }))
  await writeFile(path.join(directory, "index.html"), menu + '<style>.pad{position:absolute;top:80px;width:44px;height:44px;background:transparent;border:none}</style><button class="pad" id="pad-a" style="left:20px"></button><button class="pad" id="pad-b" style="left:30px"></button><button class="pad" id="edge" style="left:380px"></button>')
  const result = await playJourney({ directory })
  assert.equal(result.passed, true)
  assert.match(result.warning, /#pad-a center .* hits #pad-b/)
  assert.match(result.warning, /horizontal clipping.*#edge/)
})

test("workers see the shared deadline at each handoff, without prompts on reads or submissions", async () => {
  const notify = await handoffReminder("/project", { minutes: 12, until: 720000 }, "coder")
  assert.equal(notify("write", 100000), undefined)
  assert.match(notify("workflow_task_commit", 200000), /520 s left for the whole team.*independent review/)
  assert.equal(notify("workflow_task_test", 250000), undefined)
  assert.equal(notify("read", 480000), undefined)
  assert.match(notify("apply_patch", 490000), /230 s left.*required fixes/)
  assert.equal(notify("workflow_task_commit", 500000), undefined)
  assert.equal(notify("workflow_review_request", 650000), undefined)
  assert.match(notify("workflow_task_test", 670000), /Submit verified work now if complete/)
  assert.equal(notify("workflow_task_test", 700000), undefined)
  assert.equal((await handoffReminder("/project", { minutes: 12, until: 720000 }, "coder"))("edit", 720000), undefined)
})

test("a late reviewer sees remaining time without permission to waive evidence", async () => {
  const notify = await handoffReminder("/project", { minutes: 12, until: 720000 }, "reviewer")
  assert.equal(notify("workflow_review_diff", 200000), undefined)
  assert.match(notify("workflow_review_view", 510000), /210 s left.*missing requirements/)
  assert.equal(notify("workflow_review_view", 550000), undefined)
  assert.match(notify("workflow_image_check", 650000), /workflow_review_verdict.*Never approve/)
  assert.equal(notify("workflow_review_verdict", 685000), undefined)
})

test("a journey can challenge a shortcut without accepting a missing counter or banning legitimate wins", { skip: !browser }, async (t) => {
  const directory = await project(t)
  const file = path.join(directory, "test/journey.json")
  const forbid = { mode: "game", keys: 0 }
  const start = { ...steps[1], expect: { ...steps[1].expect, forbid } }
  await writeFile(file, JSON.stringify({ version: 1, steps: [steps[0], { ...start, expect: { forbid } }] }))
  await assert.rejects(readJourney(directory), /observable expectations/)
  await writeFile(file, JSON.stringify({ version: 1, steps: [steps[0], start] }))
  for (const [html, problem] of [[menu, /Missing measurement/], [menu.replace("x: 0", "x: 0, keys: 0"), /Reached forbidden state/],
    [menu.replace("x: 0", "x: 0, keys: 1"), null]]) {
    await writeFile(path.join(directory, "index.html"), html)
    const result = await playJourney({ directory })
    assert.equal(result.passed, !problem, result.summary)
    if (problem) assert.match(result.summary, problem)
  }
})

test("a bounded wait releases a held key at a measured position and still checks the result", { skip: !browser }, async (t) => {
  const directory = await project(t)
  await rm(path.join(directory, "package.json"))
  await writeFile(path.join(directory, "index.html"), `<!doctype html><output>Ready</output><script>
    const state = window.__nurelPlay = {x:0, braking:false}
    let timer
    window.onkeydown = () => {
      timer = setInterval(() => {
        state.x += 1
        document.querySelector("output").textContent = state.x
      }, 30)
    }
    window.onkeyup = () => { clearInterval(timer); state.braking = true }
  </script>`)
  const run = async (until, ms = 1800, forbid, position = [4, 15]) => {
    await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, steps: [
      { name: "ready", expect: { state: { x: 0 } } },
      { name: "brake", withinMs: 500, actions: [{ type: "down", key: "w" }, { type: "wait", until, ms }, { type: "up", key: "w" }],
        expect: { state: { x: position, braking: true }, forbid } },
    ] }))
    return playJourney({ directory })
  }
  const ok = await run({ x: [4, 15] })
  assert.equal(ok.passed, true, ok.summary)
  assert.match((await run({ x: [100, 110] }, 220)).summary, /brake failed.*timed out.*state x/)
  assert.match((await run({ x: [100, 110] }, 1500, { x: [1, 99] })).summary, /forbidden state/)
  assert.match((await run({ x: [4, 15] }, 1800, undefined, [90, 100])).summary, /Expected state x/)
  for (const until of [{}, { x: [4, 3] }, null, { x: {} }])
    await assert.rejects(run(until), /wait.until/)
})

test("a timed worker sees its handoff target before a long first implementation", async () => {
  const run = { minutes: 12, until: 720000, explicit: true }
  const notify = await handoffReminder("/project", run, "coder")
  assert.match(notify("read", 230000), /490 s left.*independent review within 250 s/)
  assert.equal(notify("bash", 240000), undefined)
  assert.equal(notify("workflow_task_commit", 255000), undefined)
  assert.equal(notify("read", 500000), undefined)
  assert.match(notify("workflow_task_test", 510000), /required fixes/)
  const late = await handoffReminder("/project", run, "coder")
  assert.match(late("bash", 669000), /Submit verified work/)
})

test("an inline icon before game scripts preserves the scene and CSS art without exposing unrelated files", async (t) => {
  const directory = await project(t)
  await rm(path.join(directory, "package.json"))
  const save = (file, bytes) => writeFile(path.join(directory, file), bytes)
  for (const file of ["skyline.png", "waves.png", "note.png", "nested.png", "icon.png", "extra.png"])
    await save(file, solidPNG(8, 8, [8, 17, 38]))
  await save("index.html", `<link rel="stylesheet" href="style.css"><style>body{background:url(./waves.png)}</style>
    <button><svg viewBox="0 0 10 10"><g><circle cx="3" cy="3" r="1"/><path d="M0 0"/></g></svg></button>
    <script src="engine.js"></script><script src="scene.js"></script><script src="game.js"></script>
    <svg><foreignObject><img src="icon.png"></foreignObject></svg>`)
  for (const file of ["engine.js", "scene.js", "game.js"]) await save(file, "void 0")
  await save("style.css", `/* url(note.png) */ .sea{background:url("skyline.png")}
    .label:before{content:"url(extra.png)"} .bad{background:url(sub/nested.png)}`)
  const served = await serveCheckout({ directory, serve: await resolveServe(directory), deadline: Date.now() + 10000 }, async (base) => {
    for (const file of ["engine.js", "scene.js", "game.js", "skyline.png", "waves.png"])
      assert.equal((await fetch(base + "/" + file)).status, 200, file)
    for (const file of ["note.png", "nested.png", "icon.png", "extra.png"])
      assert.equal((await fetch(base + "/" + file)).status, 404, file)
  })
  assert.ifError(served.error)
})

test("conflicting state and delta fail before input while touching ranges pass", { skip: !browser }, async (t) => {
  const directory = await project(t)
  await rm(path.join(directory, "package.json"))
  await writeFile(path.join(directory, "index.html"), menu.replace("x: 0", "oxygen: 30").replace('state.mode = "game"', "state.oxygen = 14"))
  for (const [oxygen, delta, passes] of [[14, [-10, -10], false], [[12, 14], [-16, -14], true]]) {
    const start = { ...steps[1], expect: { state: { oxygen }, delta: { oxygen: delta } } }
    await writeFile(path.join(directory, "test/journey.json"), JSON.stringify({ version: 1, steps: [steps[0], start] }))
    const result = await playJourney({ directory })
    assert.equal(result.passed, passes, result.summary)
    if (passes) continue
    assert.match(result.summary, /Conflicting state and delta for oxygen.*30.*14.*\[-16,-16\].*\[-10,-10\]/)
    assert.equal(result.steps[1].observed, undefined)
  }
})
