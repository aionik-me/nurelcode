import { test } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import net from "node:net"
import { once } from "node:events"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, stat, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { testBrowser } from "./fixtures/browser.js"
import { act, checkActions, findBrowser, hideOverlays, localURL, openPage, showOverlays, viewApp } from "../src/app-view.js"
import { listShots } from "../src/screenshots.js"
import { readLibrary } from "../src/image-library.js"
import { decodePNG } from "../src/png.js"
import viewPlugin from "../src/view-plugin.js"
import { pluginTool } from "../src/plugin-api.js"
import { reviewViewTool } from "../src/team-review-view.js"
import { saveRegistry } from "../src/registry.js"
import { measuredOnGrid, privateStateHome } from "./fixtures/vision-frames.js"
import { buildConfig } from "../src/config.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
// Shots measure their describers' position frames in a state folder of this file's own.
await privateStateHome()
const browser = await testBrowser()

test("only the machine's own servers can be viewed", () => {
  for (const url of ["http://localhost:5173/", "http://127.0.0.1:3000/play", "http://[::1]:8080/", "https://localhost/"]) assert.equal(localURL(url), new URL(url).href)
  for (const url of ["http://example.com/", "http://192.168.1.10:5173/", "file:///etc/passwd", "http://localhost.evil.com/", "ftp://localhost/"])
    assert.throws(() => localURL(url), /local server|http or https/, url)
})

test("a browser can be named explicitly; a missing one is reported as absent", async () => {
  assert.equal(await findBrowser({ NURELCODE_BROWSER: process.execPath }), process.execPath)
  assert.equal(await findBrowser({ NURELCODE_BROWSER: "/nonexistent/chrome" }), undefined)
})

test("an arm64 Linux Playwright headless shell is found in the cache like the x64 one", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "nurel-browser-"))
  removeLast(t, home)
  const shell = path.join(home, ".cache", "ms-playwright", "chromium_headless_shell-1194", "chrome-linux", "headless_shell")
  await mkdir(path.dirname(shell), { recursive: true })
  await writeFile(shell, "", { mode: 0o755 })
  assert.equal(await findBrowser({ HOME: home, XDG_CACHE_HOME: path.join(home, ".cache"), PATH: "" }, "linux"), shell)
})

async function site(t, html) {
  const server = http.createServer((request, response) => {
    if (request.url === "/") { response.setHeader("content-type", "text/html"); return response.end(html) }
    response.statusCode = 404
    response.end("missing")
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  return `http://127.0.0.1:${server.address().port}/`
}

const page = `<!doctype html><title>Paper Skies</title><body style="margin:0;background:#000"><canvas id="c" width="640" height="400"></canvas>
<script>const gl = document.getElementById("c").getContext("webgl"); if (gl) { gl.clearColor(0.9, 0.2, 0.2, 1); gl.clear(gl.COLOR_BUFFER_BIT) }
console.error("scene failed to load textures"); console.warn("slow frame"); fetch("/textures/classroom.png"); setTimeout(() => { throw new Error("render loop crashed") }, 10)</script>`

test("a partially visible control warns even when its center is off the phone, without flagging a carousel", { skip: !browser && "needs Chromium" }, async (t) => {
  const url = await site(t, `<!doctype html><style>
    body { margin:0 } button { width:90px; padding:0; border:0 }
    #favorites { position:absolute; left:370px; top:0 }
    nav { width:100%; overflow-x:auto; white-space:nowrap; margin-top:80px }
    #next { margin-left:370px }
  </style><button id="favorites">Favorites</button><nav><button id="next">Next</button></nav>`)
  const phone = await viewApp(url, { browser, waitMs: 100, width: 390, height: 720 })
  assert.equal(phone.consoleWarnings.length, 1)
  assert.match(phone.consoleWarnings[0], /horizontal clipping.*70px.*#favorites.*370…460/)
  assert.doesNotMatch(phone.consoleWarnings[0], /#next/)
  const desktop = await viewApp(url, { browser, waitMs: 100, width: 1280, height: 720 })
  assert.deepEqual(desktop.consoleWarnings, [])
})

test("phone views flag tiny readable-area text by location without copying text or flagging hidden labels", { skip: !browser }, async (t) => {
  const url = await site(t, `<!doctype html><style>
    .crew { font-size:7px; pointer-events:none } .pad span { font-size:8px }
    .off { font-size:8px; position:absolute; top:1600px }
    #hidden { font-size:7px; opacity:0 } #fine { font-size:15px }
    #scaled { font-size:8px; transform:scale(2); transform-origin:left; width:100px }
  </style><div class="crew">Waiting for Mira</div><div class="crew">Joined</div>
  <button class="pad"><span>Rescue</span></button><div class="off">Below fold</div>
  <div id="hidden">Invisible</div><div id="scaled">Readable</div><div id="fine">Heading</div>`)
  const phone = await viewApp(url, { browser, waitMs: 20, width: 390, height: 844 })
  assert.deepEqual(phone.consoleWarnings, ["Check small phone text. .crew at 7px, .pad span at 8px"])
  const desktop = await viewApp(url, { browser, waitMs: 20, width: 1366, height: 768 })
  assert.deepEqual(desktop.consoleWarnings, [])
})

test("a real headless browser captures the page, its console errors, exceptions and failed requests", { skip: !browser && "no Chrome or Chromium on this machine" }, async (t) => {
  const url = await site(t, page)
  const view = await viewApp(url, { browser, waitMs: 500, width: 640, height: 400 })
  assert.equal(view.title, "Paper Skies")
  assert.equal("externalOrigins" in view, false)
  assert.deepEqual([...view.png.subarray(1, 4)].map((byte) => String.fromCharCode(byte)).join(""), "PNG")
  assert.deepEqual(view.consoleErrors, ["scene failed to load textures"])
  assert.deepEqual(view.consoleWarnings, ["slow frame"])
  assert.match(view.pageErrors[0], /render loop crashed/)
  assert.deepEqual(view.failedRequests, [`${url}textures/classroom.png: HTTP 404`], "the favicon is not the app's error")
  assert.equal(view.visualFailure, view.failedRequests[0])
})

test("a disconnected image request is reported without its query or unrelated failures", { skip: !browser }, async (t) => {
  const server = http.createServer((request, response) => {
    if (request.url.startsWith("/hero?")) return request.socket.destroy()
    if (request.url !== "/") return response.writeHead(404).end()
    response.setHeader("content-type", "text/html")
    response.end('<img src="/hero?v=private"><script>fetch("/favicon.ico")</script>')
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const view = await viewApp(`http://127.0.0.1:${server.address().port}/`, { browser, waitMs: 75 })
  assert.match(view.visualFailure, /\/hero: net::ERR_/)
  assert.deepEqual(view.failedRequests, [view.visualFailure])
})

test("a local capture reports remote dependencies by origin only, including successful requests", { skip: !browser && "no Chrome or Chromium on this machine" }, async (t) => {
  const server = http.createServer((request, response) => {
    response.setHeader("Access-Control-Allow-Origin", "*")
    if (request.url.startsWith("/missing")) response.statusCode = 404
    response.end("test")
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const origin = (name) => `http://${name}.invalid:${server.address().port}`
  const url = await site(t, `<script>
    Promise.all([fetch("${origin("fonts")}/regular?token=secret"), fetch("${origin("fonts")}/bold"),
      fetch("${origin("cdn")}/missing?token=secret")]).then(replies => {
        document.title = replies.map(r => r.status).join(",")
      })
  </script>`)
  // Resolve even the external-looking names to this fixture, with all proxies disabled.
  const isolated = { launch: (flags) => ({ command: browser, args: [...flags, "--no-proxy-server", "--host-resolver-rules=MAP * 127.0.0.1"] }) }
  const view = await viewApp(url, { browser: isolated, ready: { expression: 'document.title === "200,200,404"', timeoutMs: 5000 }, waitMs: 0 })
  assert.equal(view.title, "200,200,404")
  assert.deepEqual(view.externalOrigins, [origin("fonts"), origin("cdn")])
  assert.deepEqual(view.failedRequests, [`${origin("cdn")}: HTTP 404`])
})

test("cancelling a scripted wait stops the view before its next input", { skip: !browser && "no Chrome or Chromium on this machine", timeout: 15000 }, async (t) => {
  const controller = new AbortController()
  const reason = new DOMException("Cancelled during scripted input", "AbortError")
  const state = { nextInput: false }
  const server = http.createServer((request, response) => {
    if (request.url === "/cancel") {
      const timer = setTimeout(() => controller.abort(reason), 100)
      t.after(() => clearTimeout(timer))
    }
    if (request.url === "/next") state.nextInput = true
    response.end(`<button style="position:absolute;left:0;top:0;width:100px;height:50px" onclick="fetch('/cancel')">Cancel</button>
      <button style="position:absolute;left:100px;top:0;width:100px;height:50px" onclick="fetch('/next')">Next</button>`)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)) })
  await assert.rejects(viewApp(`http://127.0.0.1:${server.address().port}/`, { browser, signal: controller.signal, waitMs: 0, width: 320, height: 200,
    actions: [{ type: "click", x: 20, y: 20 }, { type: "wait", ms: 2000 }, { type: "click", x: 150, y: 20 }] }), (error) => error === reason)
  assert.equal(state.nextInput, false)
})

test("a completed browser view releases resources so its caller exits", { skip: !browser && "no Chrome or Chromium on this machine", timeout: 45000 }, async (t) => {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { createServer } from "node:http"
    import { viewApp } from ${JSON.stringify(new URL("../src/app-view.js", import.meta.url).href)}
    const server = createServer((_request, response) => response.end("<!doctype html><title>Exit guard</title>"))
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      await viewApp("http://127.0.0.1:" + server.address().port + "/", { browser: ${JSON.stringify(browser)}, waitMs: 0, width: 200, height: 100 })
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
    console.log("VIEW_FINISHED")
  `], { stdio: ["ignore", "pipe", "pipe"] })
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL") })
  const output = { stdout: "", stderr: "" }
  const finished = Promise.withResolvers()
  child.stdout.on("data", (chunk) => { output.stdout += chunk; if (output.stdout.includes("VIEW_FINISHED")) finished.resolve() })
  child.stderr.on("data", (chunk) => { output.stderr += chunk })
  child.once("error", finished.reject)
  const exited = new Promise((resolve) => child.once("close", resolve))
  assert.equal((await Promise.race([finished.promise.then(() => ({ finished: true })), exited.then((code) => ({ code }))])).finished, true,
    `the private browser must finish and clean up before caller exit is measured: ${output.stderr}`)
  const late = Promise.withResolvers()
  const timer = setTimeout(() => late.resolve("still waiting after the view finished"), 3000)
  const code = await Promise.race([exited, late.promise])
  clearTimeout(timer)
  assert.equal(code, 0, "a completed view must release its wait timers and browser pipes")
})

test("a page that never answers names what each loopback address gave, as when another program owns the port", { skip: !browser && "no Chrome or Chromium on this machine" }, async (t) => {
  // Another program accepts connections on 127.0.0.1 and never answers; the app is on ::1.
  const silent = net.createServer(() => {})
  silent.listen(0, "127.0.0.1")
  await once(silent, "listening")
  const port = silent.address().port
  const app = http.createServer((request, response) => response.end("<title>App</title>"))
  app.listen(port, "::1")
  await once(app, "listening")
  t.after(() => { silent.close(); app.close() })
  await assert.rejects(viewApp(`http://127.0.0.1:${port}/`, { browser, waitMs: 0, timeoutMs: 12000 }),
    new RegExp(`never answered\\. 127\\.0\\.0\\.1:${port} gave no HTTP answer within 3 s; \\[::1\\]:${port} gave HTTP 200\\..*uncommon free port`))
})

test("the coordinator's tool saves the screenshot in the workspace and asks the vision model about it", { skip: !browser && "no Chrome or Chromium on this machine" }, async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-view-")))
  removeLast(t, workspace)
  const asked = []
  // The second answer skips its Subject line, as a helper that misses the format does.
  const answers = ["**Subject: not in view**\nA red canvas fills the view; no classroom is visible.", "Short answer: No – there are no such patches.\nSubject: not in view"]
  const vision = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    asked.push(body.messages.at(-1).content)
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify({ choices: [{ message: { content: answers[asked.length - 1] } }] }))
  })
  vision.listen(0, "127.0.0.1")
  await once(vision, "listening")
  t.after(() => vision.close())
  const registry = structuredClone(example)
  registry.providers.lan.models.glm.id = "glm"
  registry.providers.ollama.baseURL = `http://127.0.0.1:${vision.address().port}/v1`
  registry.providers.ollama.models.eyes = { id: "eyes:latest", vision: true }
  registry.specialists["image-to-text"] = { ...registry.specialists["image-to-text"], enabled: true, model: "ollama/eyes" }
  await measuredOnGrid(registry.providers.ollama, registry.providers.ollama.models.eyes)
  const filename = path.join(workspace, "workflow.json")
  await saveRegistry(filename, registry)
  // The browser plugin is ready on this machine (its browser is found): its tool is configured.
  const options = buildConfig(registry, filename, workspace, process.env, new Set(), {}, ["browser"]).plugin.find((item) => Array.isArray(item) && String(item[0]).endsWith("view-plugin.js"))[1]
  assert.deepEqual(options, { registry: filename, workspace, coordinator: "nurel", chatAgents: [], visionModels: [] })
  const hooks = await viewPlugin({ directory: workspace }, options)
  const url = await site(t, page)
  const result = JSON.parse(await hooks.tool.workflow_app_view.execute({ url, wait_ms: 300, question: "Is the classroom visible?" }, { agent: "nurel" }))
  const seen = "**Subject: not in view**\nA red canvas fills the view; no classroom is visible."
  assert.equal(result.description, seen)
  // Its describer's frame, measured once and kept, says how the description's positions read.
  assert.deepEqual(result.positions, { frame: "grid", converted: false, measured: new Date().toISOString().slice(0, 10) })
  // The describer said the shot cannot answer: the result leads with that, so nobody reads its "no" as a pass.
  assert.equal(result.subject, "subject not in view: this shot cannot answer the question and is no evidence either way; reframe it (camera keys in actions, a focus query in the path, a region) and take it again.")
  assert.match(result.screenshot, /^\.nurel\/screenshots\/view-\d+-[0-9a-f]{8}\.png$/)
  assert.ok((await stat(path.join(workspace, result.screenshot))).size > 0)
  // Whether the subject shows comes first; the canvas filling a quarter of the page adds the physical lens.
  assert.match(asked[0][0].text, /^Start with one line, exactly "Subject: visible", "Subject: partly visible" or "Subject: not in view": [^\n]+\nQuestion: Is the classroom visible\?\nThen, beyond the question, list anything else that looks wrong in the scene[^\n]+\nThis is a 3D or interactive scene: also check its physical plausibility [^\n]+wingspan against door width[^\n]+\nGive any position as \(x, y\) on a 0-1000 grid of the picture[^\n]+$/)
  assert.match(asked[0][1].image_url.url, /^data:image\/png;base64,/)
  assert.deepEqual(result.consoleErrors, ["scene failed to load textures"])
  // Recorded beside its frame for the screenshots gallery: who took it, what was asked and seen.
  const shots = await listShots(workspace)
  assert.equal(shots.length, 1)
  assert.deepEqual([shots[0].agent, shots[0].question, shots[0].description, shots[0].subject, shots[0].lens, shots[0].consoleErrors, shots[0].url, shots[0].viewport],
    ["nurel", "Is the classroom visible?", seen, "not in view", "both", ["scene failed to load textures"], url, { width: 1280, height: 800 }])
  assert.equal(path.relative(workspace, shots[0].frames[0].file), result.screenshot)
  // An answer without its Subject line keeps its words and frames, but says the subject is not established.
  const unclear = JSON.parse(await hooks.tool.workflow_app_view.execute({ url, wait_ms: 300, question: "Are there grass patches?" }, { agent: "nurel" }))
  assert.equal(unclear.description, answers[1])
  assert.match(unclear.subject, /^subject not established: .*no evidence whether what you asked about is in this shot or not/)
  assert.ok((await stat(path.join(workspace, unclear.screenshot))).size > 0)
  assert.deepEqual((await listShots(workspace)).map((shot) => shot.subject).toSorted(), ["not in view", "unknown"])
  await assert.rejects(hooks.tool.workflow_app_view.execute({ url, task_id: "task-0" }, { agent: "nurel" }), /not a team task id/)
  await assert.rejects(hooks.tool.workflow_app_view.execute({ url: "http://example.com/" }, { agent: "nurel" }), /Only local servers/)
  await assert.rejects(hooks.tool.workflow_app_view.execute({ url }, { agent: "muse-review" }), /Only the coordinator, a chat agent or a council member/)
  await t.test("WebGL draw failures are diagnostic and do not spend a vision call", async (t) => {
    const url = await site(t, `<!doctype html><canvas></canvas><script>
      const gl = document.querySelector("canvas").getContext("webgl")
      if (!gl) document.title = "WebGL unavailable"
      if (gl) {
        const program = gl.createProgram()
        for (const [type, source] of [[gl.VERTEX_SHADER, 'uniform float x; void main(){gl_Position=vec4(x,0.,0.,1.);}'],
          [gl.FRAGMENT_SHADER, 'void main(){gl_FragColor=vec4(1.);}']]) {
          const shader = gl.createShader(type)
          gl.shaderSource(shader, source)
          gl.compileShader(shader)
          gl.attachShader(program, shader)
        }
        gl.linkProgram(program)
        // Missing useProgram leaves the uniform on a different render pass.
        const uniform = gl.getUniformLocation(program, "x")
        for (let i = 0; i < 8; i++) gl.uniform1f(uniform, 1)
        gl.drawArrays(gl.TRIANGLES, 0, 3)
        console.warn("WebGL: INVALID_VALUE: application example")
      }
    </script>`)
    const view = JSON.parse(await hooks.tool.workflow_app_view.execute({ url, wait_ms: 100, question: "Does the scene render?" }, { agent: "nurel" }))
    if (view.title === "WebGL unavailable") return t.skip("WebGL unavailable")
    assert.equal(asked.length, 2)
    assert.equal(view.visualReview.status, "diagnostic")
    assert.match(view.description, /Bind the correct shader program/)
    assert.deepEqual(view.consoleWarnings, ["WebGL: INVALID_VALUE: application example"])
    assert.equal(view.consoleErrors.length, 2)
    assert.match(view.consoleErrors[0], /^WebGL error: INVALID_OPERATION: uniform1f/)
    assert.match(view.consoleErrors[1], /^WebGL error: INVALID_OPERATION: drawArrays/)
    assert.equal((await listShots(workspace))[0].diagnostic, true)
  })
})

// A view's browser never phones home: release 148's gate caught Chromium asking Google for the time
// and for a component while a reviewer took a screenshot. Each flag here was measured to be needed in
// the Linux browser check's container (src/app-view.js QUIET_BROWSER). No browser starts: the launch
// is refused once its arguments are seen.
test("a view's browser is launched with Chromium's background requests off, the component updater on a closed loopback port", async () => {
  const seen = []
  await assert.rejects(openPage("http://127.0.0.1:9/", { browser: { launch: async (flags) => {
    seen.push(...flags)
    throw new Error("launch refused by the test")
  } }, deadline: Date.now() + 5000 }, async () => assert.fail("no page opens")), /launch refused by the test/)
  for (const flag of ["--disable-background-networking", "--disable-component-update", "--component-updater=url-source=http://127.0.0.1:9/",
    "--disable-features=NetworkTimeServiceQuerying,OptimizationHints,MediaRouter,Translate", "--disable-sync", "--no-pings", "--no-first-run",
    "--no-default-browser-check", "--disable-default-apps", "--disable-extensions", "--metrics-recording-only"])
    assert.ok(seen.includes(flag), `the launch carries ${flag}`)
  assert.equal(new URL(seen.find((flag) => flag.startsWith("--component-updater=url-source=")).split("url-source=")[1]).hostname, "127.0.0.1")
})

// A configured browser that cannot run fails its spawn with "error" and never exits: the view
// refuses it at once, naming it, and nothing is left waiting on an exit that never comes.
test("a browser path that cannot run is refused at once with its reason", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-fake-browser-"))
  removeLast(t, directory)
  const fake = path.join(directory, "chrome-headless-shell")
  await writeFile(fake, "not a program", { mode: 0o644 })
  const started = Date.now()
  await assert.rejects(openPage("http://127.0.0.1:9/", { browser: fake, deadline: Date.now() + 10000 }, async () => assert.fail("no page opens")),
    (error) => error.message.includes("could not start") && error.message.includes("EACCES"))
  assert.ok(Date.now() - started < 2000, `refused in ${Date.now() - started} ms`)
})

test("a browser that never accepts the DevTools connection is stopped and cleaned up within the time limit", async (t) => {
  const net = await import("node:net")
  const silent = net.createServer(() => {})
  silent.listen(0, "127.0.0.1")
  await once(silent, "listening")
  t.after(() => silent.close())
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-fake-browser-"))
  removeLast(t, directory)
  const fake = path.join(directory, "browser.cjs")
  await writeFile(fake, `#!${process.execPath}\nprocess.stderr.write("DevTools listening on ws://127.0.0.1:${silent.address().port}/devtools/browser/x\\n")\nsetInterval(() => {}, 1000)\n`, { mode: 0o700 })
  const started = Date.now()
  await assert.rejects(viewApp("http://127.0.0.1:1/", { browser: fake, timeoutMs: 2500 }), /did not accept a DevTools connection|closed its DevTools connection|Could not connect/)
  assert.ok(Date.now() - started < 9000, `took ${Date.now() - started} ms`)
})

test("a page that leaves the local server is not captured, and the shown address is reported", { skip: !browser && "no Chrome or Chromium on this machine" }, async (t) => {
  const server = http.createServer((request, response) => {
    if (request.url === "/nowhere") { response.statusCode = 302; response.setHeader("location", "http://nurel-external.invalid/login"); return response.end() }
    if (request.url === "/moved") { response.statusCode = 302; response.setHeader("location", "/app"); return response.end() }
    response.setHeader("content-type", "text/html; charset=utf-8")
    // A script that sends the page elsewhere after it loads.
    if (request.url === "/leaves") return response.end("<!doctype html><title>Leaving</title><script>addEventListener('load', () => setTimeout(() => { location.href = 'about:blank#elsewhere' }, 50))</script>")
    response.end("<!doctype html><title>App</title><h1>local</h1>")
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  await assert.rejects(viewApp(`${base}/leaves`, { browser, waitMs: 500, timeoutMs: 20000 }), /navigated away from the local server to about:blank/)
  await assert.rejects(viewApp(`${base}/nowhere`, { browser, waitMs: 200, timeoutMs: 20000 }), /navigated away|Could not load/)
  const moved = await viewApp(`${base}/moved`, { browser, waitMs: 200 })
  assert.deepEqual([moved.url, moved.requested, moved.title], [`${base}/app`, `${base}/moved`, "App"])
})

test("both view tools offer compact selector clicks and reject mixed or malformed targets", async () => {
  const directory = process.cwd()
  const tool = await pluginTool({ directory })
  const app = await viewPlugin({ directory }, {})
  const schema = tool.schema
  for (const view of [app.tool.workflow_app_view, reviewViewTool({ tool })]) {
    const actions = schema.toJSONSchema(schema.object(view.args)).properties.actions
    assert.deepEqual(actions.items.properties.selector, { type: "string", maxLength: 200 })
    assert.match(actions.description, /CSS selector.*x,y/)
    assert.deepEqual(actions.items.required, ["type"])
  }
  for (const step of [{ type: "click", x: 0 }, { type: "click", y: 0 }, { type: "type", text: "x" }])
    assert.throws(() => checkActions([{ ...step, selector: "#search" }]), /only for a click without/)
  for (const selector of [null, {}, " ", "a".repeat(201), "a\nb", "a{}"])
    assert.throws(() => checkActions([{ type: "click", selector }]), /CSS selector/)
  assert.throws(() => checkActions([{ type: "tap", selector: "#play", y: 2 }]), /selector/)
  assert.throws(() => checkActions([{ type: "tap", x: 2 }]), /tap needs integer/)
})

test("phone touch comparisons reject oversized layouts and taps outside the viewport", { skip: !browser }, async (t) => {
  const url = await site(t, "<!doctype html><button id='play'>Play</button>")
  const capture = (step) => viewApp(url, { browser, width: 390, height: 844, waitMs: 0, actions: [step], pairTap: true })
  await assert.rejects(capture({ type: "tap", x: 390, y: 20 }), /inside the viewport/)
  await assert.rejects(capture({ type: "tap", selector: "#play" }), /viewport meta tag/)
  await assert.rejects(capture({ type: "click", selector: "#play" }), /ending in a tap/)
})

test("selector clicks find a revealed search input before typing and refuse unsafe targets", { skip: !browser }, async (t) => {
  const url = await site(t, `<!doctype html><button id="open" onclick="document.querySelector('form').hidden=false"><span>Open</span></button>
    <form hidden><input type="search" oninput="document.title=this.value"></form>
    <button id="off" disabled>Off</button><button id="blank" style="opacity:0">Invisible</button>
    <span style="position:relative"><button id="under">Under</button><span style="position:absolute;inset:0"></span></span>
    <button aria-hidden="true" id="hidden">Hidden</button>`)
  const result = await viewApp(url, { browser, waitMs: 25, actions: [
    { type: "click", selector: "#open" }, { type: "click", selector: 'input[type="search"]' }, { type: "type", text: "night train" },
  ] })
  assert.equal(result.title, "night train")
  await openPage(url, { browser, deadline: Date.now() + 20000 }, async ({ page }) => {
    for (const [selector, reason] of [["button", /expected one/], ["#off", /disabled/], ["#under", /covered/],
      ["#blank", /0 visible/], ["#hidden", /hidden/], ["input", /0 visible/], ["[", /CSS selector/]])
      await assert.rejects(act(page, { type: "click", selector }, new Set()), reason)
  })
})

test("several frames show whether anything moves; scripted keys, clicks and typing reach the page", { skip: !browser && "no Chrome or Chromium on this machine" }, async (t) => {
  const moving = await site(t, `<!doctype html><title>Moving</title><canvas id="c" width="200" height="100"></canvas><script>
    const c = document.getElementById("c").getContext("2d"); let x = 0
    const draw = () => { c.fillStyle = "#fff"; c.fillRect(0, 0, 200, 100); c.fillStyle = "#e33"; c.fillRect(x % 180, 40, 20, 20); x += 7; requestAnimationFrame(draw) }; draw()</script>`)
  const animated = await viewApp(moving, { browser, waitMs: 200, width: 320, height: 240, frames: 3, intervalMs: 250 })
  assert.equal(animated.frames.length, 3)
  assert.equal(animated.at[0], 0)
  assert.ok(animated.at[1] >= 250 && animated.at[2] - animated.at[1] >= 250, `capture moments ${animated.at} are measured and at least the interval apart`)
  assert.ok(animated.changes.some(Boolean), "an animation changes between frames")
  const still = await viewApp(await site(t, "<!doctype html><title>Still</title><h1>static</h1>"), { browser, waitMs: 200, width: 320, height: 240, frames: 3, intervalMs: 150 })
  assert.deepEqual(still.changes, [false, false], "a static page is identical across frames")
  const input = await site(t, `<!doctype html><title>Input</title><input id="i" autofocus><script>
    addEventListener("keydown", (event) => console.warn("down " + event.key + " " + event.code))
    addEventListener("keyup", (event) => console.warn("up " + event.key))
    addEventListener("click", (event) => console.warn("click " + event.clientX + "," + event.clientY))
    document.getElementById("i").addEventListener("input", (event) => console.warn("value " + event.target.value))</script>`)
  const pressed = await viewApp(input, { browser, waitMs: 200, width: 320, height: 240, frames: 2, intervalMs: 100,
    actions: [{ type: "click", x: 10, y: 10 }, { type: "type", text: "hi" }, { type: "press", key: "Enter" }, { type: "wait", ms: 50 }, { type: "down", key: "w" }] })
  assert.deepEqual(pressed.consoleWarnings, ["click 10,10", "value hi", "down Enter Enter", "up Enter", "down w KeyW", "value hiw", "up w"], "a held key types into the focused field and is released after the frames")
  // The arrows, Enter, Escape, Space and Tab answer to their short names in any case too.
  const aliased = await viewApp(input, { browser, waitMs: 200, width: 320, height: 240,
    actions: ["Right", "left", "UP", "arrowdown", "enter", "ESC", "space", "tab", "Return"].map((key) => ({ type: "press", key })) })
  assert.deepEqual(aliased.consoleWarnings.filter((line) => line.startsWith("down ")),
    ["down ArrowRight ArrowRight", "down ArrowLeft ArrowLeft", "down ArrowUp ArrowUp", "down ArrowDown ArrowDown", "down Enter Enter", "down Escape Escape", "down   Space", "down Tab Tab", "down Enter Enter"])
  const navigation = await viewApp(input, { browser, waitMs: 200, width: 320, height: 240,
    actions: ["end", "Home", "PageDown", "pageup"].map((key) => ({ type: "press", key })) })
  assert.deepEqual(navigation.consoleWarnings.filter((line) => line.startsWith("down ")),
    ["down End End", "down Home Home", "down PageDown PageDown", "down PageUp PageUp"])
  for (const key of ["F13", "constructor", "toString", "__proto__", "hasOwnProperty", "Rightt"])
    await assert.rejects(viewApp(input, { browser, actions: [{ type: "press", key }] }), new RegExp(`Unknown key ${key}`), key)
  await assert.rejects(viewApp(input, { browser, actions: [{ type: "click", x: -1, y: 5 }] }), /click needs integer x and y/)
  await assert.rejects(viewApp(input, { browser, frames: 9 }), /frames must be 1-8/)
})

test("a caller whose model sees images reads the frames itself; others get the helper's description of all frames", { skip: !browser && "no Chrome or Chromium on this machine" }, async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-view-native-")))
  removeLast(t, workspace)
  const asked = []
  const vision = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    asked.push(JSON.parse(Buffer.concat(chunks).toString()).messages.at(-1).content)
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify({ choices: [{ message: { content: "The square moves right between frames." } }] }))
  })
  vision.listen(0, "127.0.0.1")
  await once(vision, "listening")
  t.after(() => vision.close())
  const registry = structuredClone(example)
  registry.providers.lan.models.glm.id = "glm"
  registry.providers.ollama.baseURL = `http://127.0.0.1:${vision.address().port}/v1`
  registry.providers.ollama.models.eyes = { id: "eyes:latest", vision: true }
  registry.specialists["image-to-text"] = { ...registry.specialists["image-to-text"], enabled: true, model: "ollama/eyes" }
  await measuredOnGrid(registry.providers.ollama, registry.providers.ollama.models.eyes)
  const filename = path.join(workspace, "workflow.json")
  await saveRegistry(filename, registry)
  const url = await site(t, `<!doctype html><title>Moving</title><canvas id="c" width="200" height="100"></canvas><script>
    const c = document.getElementById("c").getContext("2d"); let x = 0
    const draw = () => { c.fillStyle = "#fff"; c.fillRect(0, 0, 200, 100); c.fillStyle = "#e33"; c.fillRect(x % 180, 40, 20, 20); x += 7; requestAnimationFrame(draw) }; draw()</script>`)
  const caller = (modelID) => ({ session: { message: async () => ({ data: { info: { providerID: "lan", modelID } } }) } })
  const options = { registry: filename, workspace, coordinator: "nurel", chatAgents: [], visionModels: ["lan/glm"] }
  const seeing = await viewPlugin({ directory: workspace, client: caller("glm") }, options)
  const own = JSON.parse(await seeing.tool.workflow_app_view.execute({ url, frames: 2, interval_ms: 250, wait_ms: 200 }, { agent: "nurel", sessionID: "ses_1", messageID: "msg_1" }))
  assert.match(own.description, /^Your model reads images: read \.nurel\/screenshots\/view-\d+-[0-9a-f]{8}\.png, \.nurel\/screenshots\/view-/)
  assert.equal(own.frames.length, 2)
  assert.match(own.motion, /changed between 1 of 1 consecutive frame pairs \(taken at 0, \d{3,} ms\)/)
  assert.equal(asked.length, 0, "the helper is not asked when the caller can see")
  const helped = await viewPlugin({ directory: workspace, client: caller("other") }, options)
  const described = JSON.parse(await helped.tool.workflow_app_view.execute({ url, frames: 2, interval_ms: 250, wait_ms: 200 }, { agent: "nurel", sessionID: "ses_1", messageID: "msg_2" }))
  assert.equal(described.description, "The square moves right between frames.")
  assert.equal(asked[0].filter((part) => part.type === "image_url").length, 2, "both frames go to the helper in one request")
  assert.match(asked[0][0].text, /These are 2 frames in order, taken at 0, \d{3,} ms; say what moves or changes between them\./)
})

test("scripted waits and frame intervals that cannot fit in the time limit are refused before a browser starts", async () => {
  const waits = Array.from({ length: 20 }, () => ({ type: "wait", ms: 5000 }))
  await assert.rejects(viewApp("http://127.0.0.1:1/", { browser: "/nonexistent/chrome", timeoutMs: 15000, actions: waits }), /scripted waits and frame intervals \(100000 ms\) do not fit in the 15000 ms time limit/)
  await assert.rejects(viewApp("http://127.0.0.1:1/", { browser: "/nonexistent/chrome", timeoutMs: 15000, frames: 8, intervalMs: 5000 }), /\(35000 ms\) do not fit/)
})

test("a page that keeps the browser busy cannot run the scripted waits past the time limit; the browser and its profile are removed", { skip: !browser && "no Chrome or Chromium on this machine" }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-busy-browser-"))
  removeLast(t, directory)
  const launched = path.join(directory, "launched")
  const wrapper = path.join(directory, "browser.sh")
  await writeFile(wrapper, `#!/bin/sh\necho "$$ $*" > "${launched}"\nexec "${browser}" "$@"\n`, { mode: 0o700 })
  // The busy page holds every evaluation until close to the limit, so the waits no longer fit.
  const busy = await site(t, `<!doctype html><title>Busy</title><script>addEventListener("load", () => setTimeout(() => { const end = Date.now() + 11000; while (Date.now() < end); }, 0))</script>`)
  const started = Date.now()
  await assert.rejects(viewApp(busy, { browser: wrapper, waitMs: 200, timeoutMs: 12000, actions: [{ type: "wait", ms: 1000 }, { type: "wait", ms: 1000 }] }),
    /ran past its 12000 ms time limit; nothing was captured|timed out/)
  assert.ok(Date.now() - started < 17000, `took ${Date.now() - started} ms`)
  const [pid, ...args] = (await readFile(launched, "utf8")).trim().split(" ")
  assert.throws(() => process.kill(Number(pid), 0), { code: "ESRCH" }, "the browser was stopped")
  await assert.rejects(stat(args.find((arg) => arg.startsWith("--user-data-dir=")).slice("--user-data-dir=".length)), { code: "ENOENT" }, "its profile was removed")
})

test("a page that shows another site in a frame is refused like one that goes there; a frame of its own is not", { skip: !browser && "no Chrome or Chromium on this machine" }, async (t) => {
  const server = http.createServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8")
    const port = server.address().port
    if (request.url === "/framed") return response.end(`<!doctype html><title>Framed</title><iframe src="http://away.localhost:${port}/inside"></iframe>`)
    if (request.url === "/own") return response.end(`<!doctype html><title>Own</title><iframe src="/inside"></iframe><iframe srcdoc="<p>written here</p>"></iframe>`)
    response.end("<!doctype html><title>Inside</title><p>inside</p>")
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  await assert.rejects(viewApp(`${base}/framed`, { browser, waitMs: 300, timeoutMs: 20000 }), /navigated away from the local server to http:\/\/away\.localhost:\d+\/inside; nothing was captured/)
  assert.equal((await viewApp(`${base}/own`, { browser, waitMs: 300, timeoutMs: 20000 })).title, "Own")
})

test("a page that leaves the local server during the input or frames is refused even if it comes back", { skip: !browser && "no Chrome or Chromium on this machine" }, async (t) => {
  // *.localhost resolves to this machine inside Chrome without any network, but is not an
  // address the viewer accepts, so it stands in for another site.
  const server = http.createServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8")
    const port = server.address().port
    if (request.url === "/back") return response.end(`<!doctype html><title>Away</title><script>setTimeout(() => location.replace("http://127.0.0.1:${port}/home"), 100)</script>`)
    response.end(`<!doctype html><title>Home</title><script>addEventListener("keydown", (event) => { if (event.key === "g") location.href = "http://away.localhost:${port}/back" })</script>`)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const home = `http://127.0.0.1:${server.address().port}/home`
  await assert.rejects(viewApp(home, { browser, waitMs: 200, frames: 3, intervalMs: 400, actions: [{ type: "press", key: "g" }] }),
    /navigated away from the local server to http:\/\/away\.localhost:\d+\/back; nothing was captured/)
  const stayed = await viewApp(home, { browser, waitMs: 200, frames: 2, intervalMs: 100, actions: [{ type: "press", key: "x" }] })
  assert.equal(stayed.url, home)
})

test("held Shift, Control, Alt and Meta set the modifier flags; Shift capitalises letters and Control or Meta with A selects all", { skip: !browser && "no Chrome or Chromium on this machine" }, async (t) => {
  const url = await site(t, `<!doctype html><title>Keys</title><input id="i" value="hello" autofocus><script>
    const i = document.getElementById("i")
    const flags = (event) => ["shift", "ctrl", "alt", "meta"].filter((name) => event[name + "Key"]).join("+") || "none"
    addEventListener("keydown", (event) => console.warn("down " + event.key + " " + flags(event)))
    addEventListener("keyup", (event) => console.warn("up " + event.key + " " + flags(event) + " " + i.selectionStart + "-" + i.selectionEnd))
    addEventListener("click", (event) => console.warn("click " + flags(event)))
    i.addEventListener("input", () => console.warn("value " + i.value))</script>`)
  const view = await viewApp(url, { browser, waitMs: 200, width: 320, height: 240, actions: [
    { type: "down", key: "Control" }, { type: "press", key: "a" }, { type: "up", key: "Control" },
    { type: "down", key: "Shift" }, { type: "press", key: "w" }, { type: "click", x: 5, y: 5 }, { type: "up", key: "Shift" },
    { type: "down", key: "Alt" }, { type: "press", key: "b" }, { type: "up", key: "Alt" },
    { type: "down", key: "Meta" }, { type: "press", key: "a" }, { type: "up", key: "Meta" },
  ] })
  assert.deepEqual(view.consoleWarnings, [
    "down Control ctrl", "down a ctrl", "up a ctrl 0-5", "up Control none 0-5",
    "down Shift shift", "down W shift", "value W", "up W shift 1-1", "click shift", "up Shift none 0-1",
    "down Alt alt", "down b alt", "up b alt 0-1", "up Alt none 0-1",
    "down Meta meta", "down a meta", "up a meta 0-1", "up Meta none 0-1",
  ], "Control+A selects all without typing, Shift+W types W, a Shift click extends the selection, Alt+B types nothing, Meta+A selects all")
})

test("hide, scale and region are refused before a browser starts unless they fit the viewport", async () => {
  const view = (options) => viewApp("http://127.0.0.1:1/", { browser: "/nonexistent/chrome", width: 1400, height: 900, ...options })
  for (const hide of [["#hud", ""], ["a { color: red }"], ["x".repeat(201)], Array.from({ length: 21 }, (_, index) => `#panel${index}`), "#hud", [3], ["#a\n#b"]])
    await assert.rejects(view({ hide }), /hide is a list of at most 20 CSS selectors/, JSON.stringify(hide))
  for (const scale of [0.5, 3.5, Number.NaN, "2"]) await assert.rejects(view({ scale }), /scale must be 1-3/, String(scale))
  for (const region of [{ x: 0, y: 0, w: 10, h: 100 }, { x: -1, y: 0, w: 100, h: 100 }, { x: 1300, y: 0, w: 200, h: 100 }, { x: 0, y: 850, w: 100, h: 100 }, { x: 0, y: 0, w: 100.5, h: 100 }, { x: 0, y: 0, w: 100 }])
    await assert.rejects(view({ region }), /region is x, y, w and h in whole CSS pixels inside the 1400×900 viewport, at least 16×16/, JSON.stringify(region))
  await assert.rejects(view({ scale: 3 }), /4200 px on its longest side/)
  // Within bounds they pass the checks: this one fails only at the missing browser.
  await assert.rejects(view({ hide: ["#hud", ".controls > .panel"], scale: 3, region: { x: 700, y: 0, w: 700, h: 900 } }), (error) => !/hide|scale|region|longest/.test(error.message))
})

// A model of a page for hideOverlays and showOverlays: elements with a box, whether they show, and
// attributes, and only the selectors those ask for (a tag, #id, .class, [attribute], tag[attribute],
// body *); anything else is not CSS to it, as ")" is not to a browser.
function modelPage(width, height, build) {
  const element = (tag, { id, className, box = [0, 0, 0, 0], shown = true, attributes = {} } = {}, ...children) => {
    const node = { tagName: tag.toUpperCase(), id, className, box, shown, attributes: new Map(Object.entries(attributes)), children: [], parentElement: null,
      getAttribute: (name) => node.attributes.get(name) ?? null, setAttribute: (name, value) => node.attributes.set(name, String(value)), removeAttribute: (name) => node.attributes.delete(name),
      getBoundingClientRect: () => ({ left: box[0], top: box[1], right: box[0] + box[2], bottom: box[1] + box[3] }), checkVisibility: () => node.shown,
      append: (child) => { child.parentElement = node; node.children.push(child) }, remove: () => node.parentElement.children.splice(node.parentElement.children.indexOf(node), 1) }
    children.forEach((item) => node.append(item))
    return node
  }
  const html = element("html", {}, element("head"), build(element))
  const all = (node = html) => [node, ...node.children.flatMap((item) => all(item))]
  const matches = (node, selector) => {
    const found = /^([a-z]*)(?:#([\w-]+)|\.([\w-]+)|\[([\w-]+)\])?$/.exec(selector)
    if (!found || !selector) throw new SyntaxError(`'${selector}' is not a valid selector`)
    return (!found[1] || node.tagName === found[1].toUpperCase()) && (!found[2] || node.id === found[2]) && (!found[3] || node.className === found[3]) && (!found[4] || node.attributes.has(found[4]))
  }
  const document = { defaultView: { innerWidth: width, innerHeight: height }, documentElement: html, head: html.children[0], body: html.children[1],
    createElement: (tag) => Object.assign(element(tag), { textContent: "" }),
    querySelectorAll: (selector) => selector === "body *" ? all(html.children[1]).slice(1) : all().filter((node) => matches(node, selector)) }
  return { document, all, find: (id) => all().find((node) => node.id === id) }
}

// What hideOverlays's style sheet hides on the model: the scene rule hides every element not marked,
// a selector's rule what it matches and everything inside.
function hiddenBy(page, marker) {
  const style = page.document.head.children.find((node) => node.tagName === "STYLE" && node.attributes.has(marker))
  if (!style) return []
  const inside = (node, selector) => node && (page.document.querySelectorAll(selector).includes(node) || inside(node.parentElement, selector))
  const selectors = [...style.textContent.matchAll(/^:is\((.+?)\), :is\(\1\) \*/gm)].map((found) => found[1])
  return page.document.querySelectorAll("body *").filter((node) => (style.textContent.includes(`:not([${marker}])`) && !node.attributes.has(marker)) || selectors.some((selector) => inside(node, selector)))
    .map((node) => node.id ?? node.className ?? node.tagName.toLowerCase())
}

// The page functions run in the page from their source text, as viewApp evaluates them there.
const fromSource = (fn) => new Function(`return (${fn})`)()

test("the scene-only look hides everything but the largest canvas and its containers, and putting it back leaves every attribute as it was", () => {
  const hide = fromSource(hideOverlays)
  const show = fromSource(showOverlays)
  const page = modelPage(1280, 800, (element) => element("body", { box: [0, 0, 1280, 800], attributes: { class: "game", style: "margin: 0" } },
    element("div", { id: "app", box: [0, 0, 1280, 800] }, element("canvas", { id: "scene", box: [0, 0, 1280, 800] })),
    element("div", { id: "hud", box: [10, 10, 600, 400], attributes: { style: "position: fixed; transition: visibility 3s" } }, element("span", { id: "keys", box: [20, 20, 100, 20], attributes: { style: "visibility: visible" } })),
    element("div", { className: "panel", box: [1000, 600, 200, 150] }),
    element("canvas", { id: "minimap", box: [1100, 10, 160, 160] }),
    element("div", { id: "closed", box: [400, 300, 200, 100], shown: false })))
  const before = page.all().map((node) => [node.tagName, [...node.attributes]])
  const result = hide(page.document, { marker: "data-nurel-scene", selectors: ["#hud", ")", "#missing"], scene: true, share: 0.25 })
  assert.deepEqual(result, { counts: [1, -1, 0], covering: 4, canvas: { width: 1280, height: 800, share: 1 } }, "the HUD, its text, the panel and the minimap cover the scene; a closed panel does not")
  assert.deepEqual(page.all().filter((node) => node.attributes.has("data-nurel-scene") && node.tagName !== "STYLE").map((node) => node.id ?? node.tagName.toLowerCase()), ["html", "body", "app", "scene"])
  assert.deepEqual(hiddenBy(page, "data-nurel-scene"), ["hud", "keys", "panel", "minimap", "closed"], "everything else is hidden, a child that sets visibility: visible too")
  const style = page.document.head.children[0].textContent
  assert.match(style, /^:not\(\[data-nurel-scene\]\), \[data-nurel-scene\]::before, \[data-nurel-scene\]::after \{ visibility: hidden !important; transition: none !important; \}$/m, "a fading panel is gone at once")
  assert.doesNotMatch(style, /missing|\)\)/, "a selector that matches nothing, or is not CSS, adds no rule")
  show(page.document, "data-nurel-scene")
  assert.deepEqual(page.all().map((node) => [node.tagName, [...node.attributes]]), before, "every element's attributes, inline styles included, are exactly as before")
  assert.deepEqual(page.document.head.children, [], "the style sheet is gone")
})

test("the scene-only look changes nothing on a page without a large canvas, or where nothing covers it; a project's selectors still hide their overlays", () => {
  const hide = fromSource(hideOverlays)
  const small = modelPage(1280, 800, (element) => element("body", { box: [0, 0, 1280, 800] }, element("canvas", { id: "chart", box: [0, 0, 400, 300] }), element("div", { id: "legend", box: [0, 0, 100, 50] })))
  assert.deepEqual(hide(small.document, { marker: "data-nurel-scene", selectors: [], scene: true, share: 0.25 }), { counts: [], covering: 0 }, "a chart of an eighth of the page is no scene")
  assert.deepEqual(small.all().filter((node) => node.attributes.size), [])
  const offscreen = modelPage(1280, 800, (element) => element("body", { box: [0, 0, 1280, 800] }, element("canvas", { id: "world", box: [0, 700, 1280, 2000] })))
  assert.equal(hide(offscreen.document, { marker: "data-nurel-scene", selectors: [], scene: true, share: 0.25 }).canvas, undefined, "only the part on screen counts")
  const clear = modelPage(1280, 800, (element) => element("body", { box: [0, 0, 1280, 800] }, element("header", { box: [0, 0, 1280, 80] }), element("canvas", { id: "world", box: [0, 80, 1280, 720] })))
  assert.deepEqual(hide(clear.document, { marker: "data-nurel-scene", selectors: ["#missing"], scene: true, share: 0.25 }), { counts: [0], covering: 0, canvas: { width: 1280, height: 720, share: 0.9 } })
  assert.deepEqual([clear.document.head.children, clear.all().filter((node) => node.attributes.size)], [[], []], "nothing covers the canvas: nothing changes")
  const dom = modelPage(1280, 800, (element) => element("body", { box: [0, 0, 1280, 800] }, element("svg", { id: "board", box: [0, 0, 800, 800] }), element("div", { id: "hud", box: [0, 0, 300, 100] }, element("b", { box: [0, 0, 50, 20] }))))
  assert.deepEqual(hide(dom.document, { marker: "data-nurel-scene", selectors: ["#hud"], scene: true, share: 0.25 }), { counts: [1], covering: 0 })
  assert.deepEqual(hiddenBy(dom, "data-nurel-scene"), ["hud", "b"], "the project's overlay and what is inside it, nothing else")
  // The agent's hide keeps a rule for a selector that matches nothing yet: the input may open that panel later.
  const later = modelPage(1280, 800, (element) => element("body", { box: [0, 0, 1280, 800] }))
  assert.deepEqual(hide(later.document, { marker: "data-nurel-hide", selectors: ["#help", "["] }), { counts: [0, -1], covering: 0 })
  assert.match(later.document.head.children[0].textContent, /^:is\(#help\), :is\(#help\) \* \{ visibility: hidden !important; transition: none !important; \}$/)
})

test("a scene is shot for judging: hidden overlays, a sharper scale and only the region asked for", { skip: !browser && "no Chrome or Chromium on this machine" }, async (t) => {
  const url = await site(t, `<!doctype html><title>Hangar</title><body style="margin:0;background:#00f">
    <div id="hud" style="position:fixed;left:0;top:0;width:200px;height:100px;background:#f00"><span style="visibility:visible;display:block;width:24px;height:24px;background:#0f0"></span></div>
    <div class="panel" style="position:fixed;right:0;bottom:0;width:80px;height:60px;background:#0f0"></div></body>`)
  const pixel = (png, x, y) => {
    const picture = decodePNG(png)
    const at = (y * picture.width + x) * 4
    return { width: picture.width, height: picture.height, rgb: [...picture.data.subarray(at, at + 3)] }
  }
  const plain = await viewApp(url, { browser, waitMs: 100, width: 320, height: 240 })
  assert.deepEqual(pixel(plain.png, 150, 80), { width: 320, height: 240, rgb: [255, 0, 0] }, "the HUD covers the scene")
  assert.deepEqual(pixel(plain.png, 10, 10).rgb, [0, 255, 0], "the child is visible over the HUD")
  const judged = await viewApp(url, { browser, waitMs: 100, width: 320, height: 240, hide: ["#hud", ".panel", "#missing", ")"], scale: 2, region: { x: 0, y: 0, w: 240, h: 120 } })
  assert.deepEqual(judged.hidden, [{ selector: "#hud", matched: 1 }, { selector: ".panel", matched: 1 }, { selector: "#missing", matched: 0 }, { selector: ")", invalid: true }])
  assert.deepEqual([judged.scale, judged.region], [2, { x: 0, y: 0, w: 240, h: 120 }])
  assert.deepEqual(pixel(judged.png, 300, 160), { width: 480, height: 240, rgb: [0, 0, 255] }, "the region at twice the scale, with the HUD hidden")
  assert.deepEqual(pixel(judged.png, 20, 20).rgb, [0, 0, 255], "the explicitly visible child is hidden too")
})

// A canvas scene under a HUD that fades out slowly and has a child that sets visibility: visible,
// as a three.js app's help panel; the page reports on each key release whether anything of the
// scene-only look is left.
const hangar = `<!doctype html><title>Hangar</title><body style="margin:0">
  <canvas id="scene" style="position:fixed;inset:0;width:100vw;height:100vh"></canvas>
  <div id="hud" style="position:fixed;left:0;top:0;width:200px;height:100px;background:#f00;transition:visibility 3s"><span style="visibility:visible">W/S throttle</span></div>
  <script>const canvas = document.getElementById("scene"); canvas.width = innerWidth; canvas.height = innerHeight
  const gl = canvas.getContext("webgl"); gl.clearColor(0, 0, 1, 1); gl.clear(gl.COLOR_BUFFER_BIT)
  addEventListener("keyup", () => console.warn("released: " + document.querySelectorAll("[data-nurel-scene]").length + " marks, HUD " + getComputedStyle(document.getElementById("hud")).visibility
    + ", style " + document.getElementById("hud").getAttribute("style")))</script>`
const released = "released: 0 marks, HUD visible, style position:fixed;left:0;top:0;width:200px;height:100px;background:#f00;transition:visibility 3s"

function pixelOf(png, x, y) {
  const picture = decodePNG(png)
  const at = (y * picture.width + x) * 4
  return [...picture.data.subarray(at, at + 3)]
}

test("a canvas under overlays is also taken as the scene alone, without a reload or input, and the page is put back exactly", { skip: !browser && "no Chrome or Chromium on this machine" }, async (t) => {
  const url = await site(t, hangar)
  const options = { browser, waitMs: 100, width: 320, height: 240, actions: [{ type: "down", key: "x" }] }
  const both = await viewApp(url, { ...options, overlays: "both" })
  assert.deepEqual(both.overlays, { asked: "both", taken: "both", canvas: { width: 320, height: 240, share: 1 }, covering: 2 })
  assert.deepEqual([pixelOf(both.scene, 150, 80), pixelOf(both.png, 150, 80)], [[0, 0, 255], [255, 0, 0]],
    "the scene alone shows the canvas where the HUD was, at once despite its fade; the frame after it shows the HUD again")
  assert.equal(both.frames.length, 1, "the scene-only picture is not one of the timed frames")
  assert.deepEqual(both.consoleWarnings, [released], "nothing of the scene-only look is left, the HUD's own style untouched")
  const scene = await viewApp(url, { ...options, overlays: "scene", frames: 2, intervalMs: 100 })
  assert.deepEqual([scene.overlays.taken, scene.scene, scene.frames.map((frame) => pixelOf(frame, 150, 80))], ["scene", undefined, [[0, 0, 255], [0, 0, 255]]], "scene takes every frame of the scene alone")
  assert.deepEqual(scene.consoleWarnings, [released])
  const plain = await viewApp(url, options)
  assert.deepEqual([plain.overlays, plain.scene, pixelOf(plain.png, 150, 80)], [undefined, undefined, [255, 0, 0]], "as-is, the default here, is the page as the user sees it")
})

test("a page without a canvas gets one shot, unless the project's overlays match there; a bare canvas needs no second look", { skip: !browser && "no Chrome or Chromium on this machine" }, async (t) => {
  const url = await site(t, `<!doctype html><title>Board</title><body style="margin:0;background:#0f0"><div id="hud" style="position:fixed;left:0;top:0;width:200px;height:100px;background:#f00"></div></body>`)
  const options = { browser, waitMs: 100, width: 320, height: 240, overlays: "both" }
  const page = await viewApp(url, options)
  assert.deepEqual([page.overlays, page.scene, page.frames.length], [{ asked: "both", taken: "as-is", covering: 0 }, undefined, 1])
  const project = await viewApp(url, { ...options, sceneHide: ["#hud", "#help", "a["] })
  assert.deepEqual(project.overlays, { asked: "both", taken: "both", covering: 0, hidden: [{ selector: "#hud", matched: 1 }, { selector: "#help", matched: 0 }, { selector: "a[", invalid: true }] })
  assert.deepEqual([pixelOf(project.scene, 10, 10), pixelOf(project.png, 10, 10)], [[0, 255, 0], [255, 0, 0]])
  const bare = await viewApp(await site(t, `<!doctype html><title>Bare</title><body style="margin:0"><canvas style="width:100vw;height:100vh;display:block"></canvas></body>`), options)
  assert.deepEqual([bare.overlays.taken, bare.overlays.covering, bare.scene], ["as-is", 0, undefined])
  await assert.rejects(viewApp(url, { ...options, overlays: "none" }), /overlays must be as-is, scene, both/)
  await assert.rejects(viewApp(url, { ...options, sceneHide: ["#a { color: red }"] }), /sceneHide is a list of at most 20 CSS selectors/)
})

test("the view tools return and record both shots of a canvas under overlays, labelled, and honour overlays and the project's overlays", { skip: !browser && "no Chrome or Chromium on this machine", timeout: 60000 }, async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-view-overlays-")))
  removeLast(t, workspace)
  const filename = path.join(workspace, "workflow.json")
  await saveRegistry(filename, example)
  const caller = { session: { message: async () => ({ data: { info: { providerID: "lan", modelID: "glm" } } }) } }
  const hooks = await viewPlugin({ directory: workspace, client: caller }, { registry: filename, workspace, coordinator: "nurel", chatAgents: [], visionModels: ["lan/glm"] })
  const look = async (args) => JSON.parse(await hooks.tool.workflow_app_view.execute({ wait_ms: 100, width: 320, height: 240, ...args }, { agent: "nurel", sessionID: "ses_1", messageID: "msg_1" }))
  const url = await site(t, hangar)
  const both = await look({ url })
  assert.match(both.screenshot, /^\.nurel\/screenshots\/view-\d+-[0-9a-f]{8}\.png$/)
  assert.equal(both.scene, both.screenshot.replace(/\.png$/, "-2.png"))
  assert.equal(both.overlays, "screenshot: as the user sees it, with overlays; scene: scene only, overlays hidden (hid 2 elements over the 320×240 canvas).")
  assert.match(both.description, new RegExp(`^Your model reads images: read ${both.screenshot} \\(as the user sees it, with overlays\\) and ${both.scene} \\(scene only, overlays hidden\\)\\. This is a 3D or interactive scene: also check its physical plausibility`))
  assert.deepEqual(both.images.map((line) => line.replace(/^\[IMG-[0-9a-f]+ · [^\]]*\] /, "")), ["as the user sees it, with overlays", "scene only, overlays hidden"])
  const [recorded] = await listShots(workspace)
  assert.deepEqual([recorded.scene, recorded.overlays.taken, recorded.frames.map((frame) => frame.name), recorded.times.length],
    [[path.basename(both.scene)], "both", [path.basename(both.screenshot), path.basename(both.scene)], 1])
  const subjects = [...(await readLibrary(workspace)).records.values()].map((record) => record.subject)
  assert.deepEqual(subjects, ["view:/", "view:/#scene"], "the image library keeps the scene-only picture's versions apart")
  const asIs = await look({ url, overlays: "as-is" })
  assert.deepEqual([asIs.scene, asIs.overlays, asIs.images.length], [undefined, undefined, 1])
  const scene = await look({ url, overlays: "scene", lens: "look" })
  assert.deepEqual([scene.scene, scene.overlays, scene.description], [undefined, "scene only, overlays hidden (hid 2 elements over the 320×240 canvas).",
    `Your model reads images: read ${scene.screenshot} (scene only, overlays hidden) to see the screenshot.`], "lens look leaves the physical check out")
  const crowded = await look({ url, frames: 8, interval_ms: 50 })
  assert.deepEqual([crowded.frames.length, crowded.scene, crowded.overlays], [8, undefined, "8 frames leave no room for a scene-only shot; take one with overlays scene."])
  // The project names its own overlays for a page the generic look cannot tell apart.
  await mkdir(path.join(workspace, ".nurel"), { recursive: true })
  await writeFile(path.join(workspace, ".nurel/testing.json"), JSON.stringify({ overlays: ["#hud"] }))
  const board = await look({ url: await site(t, `<!doctype html><title>Board</title><body style="margin:0;background:#0f0"><div id="hud" style="width:100px;height:50px;background:#f00"></div></body>`) })
  assert.deepEqual([Boolean(board.scene), board.overlays], [true, "screenshot: as the user sees it, with overlays; scene: scene only, overlays hidden (hid #hud)."])
  await writeFile(path.join(workspace, ".nurel/testing.json"), "{")
  const unread = await look({ url })
  assert.match(unread.overlays, /^screenshot: .*\(hid 2 elements over the 320×240 canvas\)\. The project's overlays were not hidden: .*testing\.json is not valid JSON/, "a broken testing.json costs only its overlays")
})

test("the project's probe is evaluated in the page with bounded time and output, its errors caught, and a canvas page is told apart", { skip: !browser && "no Chrome or Chromium on this machine", timeout: 90000 }, async (t) => {
  const url = await site(t, `<!doctype html><title>Hangar</title><body style="margin:0"><canvas style="position:fixed;inset:0;width:100vw;height:100vh"></canvas><script>
    window.__scene = { report: () => ({ plane: { wingspan: 9.1, wheelsAboveFloor: 0.004 }, door: { width: 8 } }), huge: () => "x".repeat(10000), later: async () => ({ settled: true }) }</script>`)
  const view = (probe, extra = {}) => viewApp(url, { browser, waitMs: 50, width: 320, height: 240, probe, ...extra })
  const shot = await view("window.__scene?.report()")
  assert.deepEqual(shot.probe, { value: { plane: { wingspan: 9.1, wheelsAboveFloor: 0.004 }, door: { width: 8 } } })
  assert.equal(shot.sceneCanvas, true, "a canvas filling the page is a scene, overlays looked at or not")
  assert.deepEqual((await view("window.__scene.later() // settles")).probe, { value: { settled: true } }, "a promise is awaited; a trailing comment ends")
  assert.deepEqual((await view("window.__scene.huge()")).probe, { truncated: `"${"x".repeat(3999)}`, chars: 10002 })
  assert.match((await view("window.__scene.missing()")).probe.error, /^TypeError: window\.__scene\.missing is not a function/)
  assert.match((await view("window.__scene.report(")).probe.error, /^SyntaxError/)
  assert.deepEqual((await view("undefined")).probe, { error: "it gave nothing JSON can hold (undefined or a function)" })
  const started = Date.now()
  assert.deepEqual((await view("new Promise(() => {})")).probe, { error: "Error: no answer within 3000 ms" })
  const looping = await view("(() => { for (;;) {} })()")
  assert.match(looping.probe.error, /^it was stopped after 3000 ms or failed in the browser/, "a synchronous loop is stopped by the evaluation's own timeout")
  assert.ok(Date.now() - started < 30000, "neither waits out the view's time limit")
  assert.ok(looping.png.length > 0, "the frames were taken before the probe")
  const none = await viewApp(await site(t, "<!doctype html><title>Form</title><form><input></form>"), { browser, waitMs: 50, width: 320, height: 240 })
  assert.deepEqual([none.sceneCanvas, none.probe], [undefined, undefined], "a form is no scene, and no probe is set")
  await assert.rejects(viewApp(url, { browser, probe: " " }), /probe is a JavaScript expression of at most 1000 characters/)
})

test("the view tool attaches and records the probe and the lens, physical by default on a canvas page and as asked elsewhere", { skip: !browser && "no Chrome or Chromium on this machine", timeout: 60000 }, async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-view-probe-")))
  removeLast(t, workspace)
  const filename = path.join(workspace, "workflow.json")
  await saveRegistry(filename, example)
  await mkdir(path.join(workspace, ".nurel"), { recursive: true })
  await writeFile(path.join(workspace, ".nurel/testing.json"), JSON.stringify({ probe: "window.__scene?.report()" }))
  const caller = { session: { message: async () => ({ data: { info: { providerID: "lan", modelID: "glm" } } }) } }
  const hooks = await viewPlugin({ directory: workspace, client: caller }, { registry: filename, workspace, coordinator: "nurel", chatAgents: [], visionModels: ["lan/glm"] })
  const look = async (args) => JSON.parse(await hooks.tool.workflow_app_view.execute({ wait_ms: 50, width: 320, height: 240, overlays: "as-is", ...args }, { agent: "nurel", sessionID: "ses_1", messageID: "msg_1" }))
  const scene = await look({ url: await site(t, `<!doctype html><body style="margin:0"><canvas style="width:100vw;height:100vh;display:block"></canvas><script>window.__scene = { report: () => ({ wingspan: 9.1, door: 8 }) }</script>`), question: "Does the plane fit through the door?" })
  assert.deepEqual(scene.probe, { value: { wingspan: 9.1, door: 8 } })
  assert.match(scene.description, /^Your model reads images: [^\n]+ First check that what you ask about is in view [^\n]+ This is a 3D or interactive scene: also check its physical plausibility/)
  const form = await look({ url: await site(t, "<!doctype html><title>Form</title><form><input></form>") })
  assert.deepEqual([form.probe, form.description.includes("physical")], [{ error: "it gave nothing JSON can hold (undefined or a function)" }, false])
  const asked = await look({ url: await site(t, "<!doctype html><title>Form</title><form><input></form>"), lens: "physical" })
  assert.match(asked.description, /This is a 3D or interactive scene/)
  // Without the page's numbers a 3D shot is one angle, which hides depth; with them it needs no other.
  assert.deepEqual([scene.angles, form.angles], [undefined, undefined])
  assert.match(asked.angles, /^one camera angle hides depth: .+ shoot it again from another side/)
  const [last, , first] = await listShots(workspace)
  assert.deepEqual([first.probe, first.lens, last.lens], [{ value: { wingspan: 9.1, door: 8 } }, "both", "physical"])
})

test("a parallel UI checkout reports absent planned models and HTML returned in place of an asset", { skip: !browser && "no Chromium" }, async (t) => {
  const { shootApp } = await import("../src/app-shot.js")
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-model-preview-")))
  removeLast(t, workspace)
  const checkout = path.join(workspace, "candidate")
  await mkdir(checkout)
  await mkdir(path.join(workspace, "assets"))
  await writeFile(path.join(workspace, "assets/assets.json"), JSON.stringify({ version: 1, assets: [
    { id: "tower", role: "hero", size_m: 12, file: "public/tower.glb" },
  ] }))
  const server = http.createServer((request, response) => {
    if (request.url === "/public/other.glb" || request.url === "/tower.glb") {
      response.writeHead(200, { "content-type": "model/gltf-binary" })
      return response.end("model")
    }
    response.writeHead(200, { "content-type": "text/html" })
    response.end(`<canvas width="640" height="400"></canvas><script>fetch("${request.url === "/fixed" ? "/tower.glb" : "/public/tower.glb?v=2"}"); fetch("/public/other.glb"); fetch("/info")</script>`)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const shoot = () => shootApp({ workspace, checkout, url: `http://127.0.0.1:${server.address().port}/`, args: { width: 640, height: 400, wait_ms: 400 }, context: {}, native: true })
  const shot = await shoot()
  assert.match(shot.result.description, /Missing planned hero assets in this checkout: tower/)
  assert.equal(shot.fields.description, shot.result.description)
  assert.equal(shot.result.failedRequests.length, 1)
  assert.match(shot.result.failedRequests[0], /tower.glb: expected an asset but received HTML/)
  await mkdir(path.join(checkout, "public"))
  await writeFile(path.join(checkout, "public/tower.glb"), "fixture")
  const present = await shoot()
  assert.doesNotMatch(present.result.description, /Missing planned/)
  assert.equal(present.fields.failedRequests.length, 1, "file presence does not prove delivery")
  assert.match(present.fields.failedRequests[0], /omit \/public\//)
  assert.doesNotMatch(present.fields.failedRequests[0], /v=2/)
  assert.match(present.result.description, /Verify delivery/)
  const fixed = await shootApp({ workspace, checkout, url: `http://127.0.0.1:${server.address().port}/fixed`, args: { width: 640, height: 400, wait_ms: 400 }, context: {}, native: true })
  assert.deepEqual(fixed.fields.failedRequests, [])
  assert.doesNotMatch(fixed.result.description, /Verify delivery/)
})

test("managed WebGL2 previews catch undersized instanced buffers while preserving bindings", { skip: !browser }, async t => {
  const url = await site(t, `<canvas></canvas><script>
    const gl = document.querySelector('canvas').getContext('webgl2')
    if (!gl) document.title = 'unavailable'
    else {
      const program = gl.createProgram()
      for (const [type, source] of [
        [gl.VERTEX_SHADER, 'layout(location=0) in vec2 p; layout(location=1) in float x; void main(){gl_Position=vec4(p.x+x,p.y,0.,1.); gl_PointSize=1.;}'],
        [gl.FRAGMENT_SHADER, 'precision mediump float; out vec4 color; void main(){color=vec4(1.);}']]) {
        const shader = gl.createShader(type)
        gl.shaderSource(shader, '#version 300 es\\n'+source)
        gl.compileShader(shader)
        gl.attachShader(program,shader)
      }
      gl.linkProgram(program)
      gl.useProgram(program)
      const buffer = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER,buffer)
      gl.bufferData(gl.ARRAY_BUFFER,24,gl.STATIC_DRAW)
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0,2,gl.FLOAT,false,12,0)
      gl.enableVertexAttribArray(1)
      gl.vertexAttribPointer(1,1,gl.FLOAT,false,12,8)
      gl.vertexAttribDivisor(1,2)
      gl.bindBuffer(gl.ARRAY_BUFFER,null)
      gl.drawArraysInstanced(gl.POINTS,0,1,4)
      gl.drawArraysInstanced(gl.POINTS,0,1,5)
      document.title = gl.getParameter(gl.ARRAY_BUFFER_BINDING) === null ? 'restored' : 'changed'
    }
  </script>`)
  const view = await viewApp(url, { browser, checkInstances: true, waitMs: 50 })
  if (view.title === "unavailable") return t.skip("WebGL2 unavailable")
  assert.equal(view.title, "restored")
  assert.deepEqual(view.consoleErrors.filter(line => line.includes("attribute slot")).map(line => line.split(".")[0]),
    ["WebGL error: requested 5 instances but attribute slot 1 holds 4"])
})
