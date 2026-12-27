import { spawn } from "node:child_process"
import http from "node:http"
import { once } from "node:events"
import { constants } from "node:fs"
import { access, mkdtemp, readdir, realpath, rm } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import timers from "node:timers/promises"
import { processGroupGone } from "./team-command.js"
import { xdgFolders } from "./folders.js"

const LIMIT = 20
// The part of the viewport the largest visible canvas must show for the page to count as a scene
// whose overlays a scene-only capture hides: a full-window three.js app, or a 640×480 game in a laptop window.
const SCENE_SHARE = 0.25
// The attributes that mark what hideOverlays added to a page: the agent's hide, the scene-only look.
const HIDE_MARK = "data-nurel-hide"
const SCENE_MARK = "data-nurel-scene"
const OVERLAYS = ["as-is", "scene", "both"]
// Whether a canvas shows SCENE_SHARE of the viewport, overlays or not: such a page is a 3D or game
// scene, which the app view also checks for physical plausibility (src/app-shot.js).
const SCENE_CANVAS = `[...document.querySelectorAll("canvas")].some((canvas) => { const rect = canvas.getBoundingClientRect()
  return Math.max(0, Math.min(rect.right, innerWidth) - Math.max(rect.left, 0)) * Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0)) >= ${SCENE_SHARE} * innerWidth * innerHeight })`
// The project's scene probe (.nurel/testing.json probe): how long it may take in the page and how
// much of its JSON a view keeps.
const PROBE_MS = 3000
const PROBE_CHARS = 4000
// A motion run's wall time beyond page load (design/motion-evidence.md §11), shared by its attempts.
export const MOTION_WALL_MS = 60000

// A headless browser to drive: NURELCODE_BROWSER, then a headless shell from Playwright's cache,
// then (Linux only) a system Chrome or Chromium. On macOS an application bundle (/Applications/Google
// Chrome.app and the like) is never launched, including an explicit override: even headless it
// bounces in the Dock and sounds an alert. NurelCode's own browser is the headless shell.
export async function findBrowser(env = process.env, platform = process.platform) {
  const exists = (file) => access(file).then(async () => { await headlessExecutable(file); return file }, () => undefined)
  if (env.NURELCODE_BROWSER) return exists(env.NURELCODE_BROWSER)
  const home = env.HOME ?? homedir()
  for (const cache of [path.join(home, "Library", "Caches", "ms-playwright"), path.join(xdgFolders(env).cache, "ms-playwright")]) {
    const builds = (await readdir(cache).catch(() => [])).filter((name) => /^chromium_headless_shell-\d+$/.test(name)).sort().reverse()
    for (const build of builds)
      for (const inner of ["chrome-headless-shell-mac-arm64/chrome-headless-shell", "chrome-headless-shell-mac-x64/chrome-headless-shell", "chrome-headless-shell-linux64/chrome-headless-shell", "chrome-linux/headless_shell"])
        if (await exists(path.join(cache, build, inner))) return path.join(cache, build, inner)
  }
  if (platform === "darwin") return undefined
  for (const file of ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium"])
    if (await exists(file)) return file
}

// Discovery is not the launch boundary: callers can supply their own path or launcher. Resolve
// the executable again before spawn so an override or symlink cannot start a desktop app.
async function headlessExecutable(command, env = process.env) {
  for (const file of command.includes(path.sep) ? [path.resolve(command)] : (env.PATH ?? "").split(path.delimiter).map((folder) => path.resolve(folder, command))) {
    const resolved = await realpath(file).catch((error) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined
      throw error
    })
    if (!resolved) continue
    if (!command.includes(path.sep) && !await access(resolved, constants.X_OK).then(() => true, () => false)) continue
    if ([file, resolved].some((name) => name.split(path.sep).some((part) => /\.app$/i.test(part))))
      throw new Error("A browser application bundle cannot run headless without opening in the Dock; use chrome-headless-shell instead")
    return resolved
  }
  throw new Error(`The browser executable does not exist: ${command}`)
}

// Only the machine's own servers: the coordinator checks its dev server, it does not browse.
export function localURL(input) {
  const url = new URL(input)
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Use an http or https URL of a local server")
  if (!localHost(url.hostname))
    throw new Error(`Only local servers can be viewed (localhost, 127.x.x.x or ::1); ${url.hostname} is not one`)
  return url.href
}

function localHost(host) {
  return host === "localhost" || host === "[::1]" || /^127(\.\d{1,3}){3}$/.test(host)
}

function isLocal(address) {
  try { localURL(address); return true } catch { return false }
}

// Load a page in a headless browser with a private, temporary profile, let it settle, and
// capture what a person would see plus what the page reported: console errors and
// warnings, uncaught exceptions, and failed or erroring requests. The browser and its
// profile are always removed. Everything, including the scripted waits and the time between
// frames, stays within one time limit: by default 30 seconds plus those requested waits.
// browser is a program's path, or a launch ({ label, launch(flags, { url }) }) that gives the
// command, its arguments and environment, and a stop for whatever outlives the process.
// For judging a scene rather than seeing that it renders: hide lists CSS selectors (HUD, overlays,
// debug panels) hidden after the scripted input and before the frames, scale renders the page at
// that device scale factor (1-3) for sharper detail, and region ({ x, y, w, h } in CSS pixels of the
// viewport) captures only that part of it, at that scale.
// overlays "scene" or "both" also look at the scene alone, its overlays hidden (hideOverlays: all but
// the largest canvas and its containers, plus the sceneHide selectors), without a reload, a
// navigation or input: scene takes every frame that way, both one picture (scene) just before the
// frames, then puts the page back so the frames show it as the user sees it. Either is taken only
// when something visible covers the canvas or a sceneHide selector matches; overlays says what was found.
// sceneCanvas says a large canvas shows. probe is a JavaScript expression the project exposes for
// debugging (window.__scene?.report()), evaluated once the frames are taken: probe holds its JSON
// value, or why there is none, within PROBE_MS and PROBE_CHARS. ready ({ expression, timeoutMs }) is
// for a page that starts after its load event (a game engine fetching its code): the expression is
// polled until it gives true, or a string saying why the page cannot start, for at most timeoutMs
// (added to the time limit) before the settle wait; ready says how it went ({ ms, failed? or
// timedOut? }), and the frames are taken either way.
// trace (src/motion-run.js runMotion's, for a view's run: { plan, web, mode, inputs, budget, signal,
// fixed, candidate }) records a motion scenario in place of the timed frames, after the input, the
// hiding and the scene-only picture: motion holds what the collector (src/motion-run.js collect)
// recorded, its captures with their pictures; fixed keeps the timed frames while the trace is
// recorded. A page without the subject's state() gets the timed frames, and motion says why.
// Without trace nothing of this loads or runs.
export async function viewApp(url, { browser, waitMs = 2500, width = 1280, height = 800, timeoutMs, frames = 1, intervalMs = 500, actions = [], hide = [], scale = 1, region, pairTap = false, phone = false, checkInstances = false,
  overlays = "as-is", sceneHide = [], probe, ready, trace, signal = trace?.signal } = {}) {
  signal?.throwIfAborted()
  const steps = checkActions(actions)
  const touch = phone || steps.some((step) => step.type === "tap")
  const finalInput = pairTap && steps.findLast((step) => step.type !== "wait")
  if (pairTap && (finalInput?.type !== "tap" || width > 480 || frames !== 1 || hide.length || region || trace || overlays !== "as-is"))
    throw new Error("View(touch) needs a phone width up to 480, overlays as-is and one full view ending in a tap. The before frame is captured automatically.")
  if (steps.some((step) => step.type === "tap" && (step.x >= width || step.y >= height))) throw new Error("tap needs coordinates inside the viewport")
  if (!Number.isInteger(frames) || frames < 1 || frames > 8) throw new Error("frames must be 1-8")
  if (!Number.isInteger(intervalMs) || intervalMs < 50 || intervalMs > 5000) throw new Error("interval must be 50-5000 ms")
  if (!OVERLAYS.includes(overlays)) throw new Error(`overlays must be ${OVERLAYS.join(", ")}`)
  const clip = checkCapture({ hide, sceneHide, scale, region, width, height })
  if (probe !== undefined && (typeof probe !== "string" || !probe.trim() || probe.length > 1000)) throw new Error("probe is a JavaScript expression of at most 1000 characters")
  if (ready !== undefined && !(typeof ready?.expression === "string" && ready.expression.trim() && ready.expression.length <= 2000 && Number.isInteger(ready.timeoutMs) && ready.timeoutMs >= 1000 && ready.timeoutMs <= 120000))
    throw new Error("ready is a JavaScript expression of at most 2000 characters with a timeoutMs of 1000-120000")
  if (trace !== undefined && !(trace !== null && typeof trace === "object" && trace.plan !== null && typeof trace.plan === "object" && Number.isInteger(trace.budget) && trace.budget >= 1000))
    throw new Error("trace takes runMotion's motion plan and its wall-time budget in ms")
  // A motion scenario takes its frames at its events, unless its frames stay at fixed times.
  const scripted = steps.reduce((sum, step) => sum + (step.type === "wait" ? step.ms : 0), 0) + (!trace || trace.fixed ? (frames - 1) * intervalMs : 0)
  const limit = timeoutMs ?? 30000 + scripted + (ready?.timeoutMs ?? 0) + (trace ? trace.budget : 0)
  if (scripted > Math.max(0, limit - 10000)) throw new Error(`The scripted waits and frame intervals (${scripted} ms) do not fit in the ${limit} ms time limit`)
  const deadline = Date.now() + limit
  const within = (ms) => { if (Date.now() + ms > deadline) throw new Error(`The view ran past its ${limit} ms time limit; nothing was captured`) }
  return openPage(url, { browser, width, height, scale, touch, checkInstances, deadline, reserveMs: scripted + (trace ? trace.budget : 0), ready, signal }, async (session) => {
    const page = session.page
    const stayed = session.stayed
    const started = session.started
    const report = session.report
    await timers.setTimeout(Math.max(0, Math.min(waitMs, deadline - Date.now() - 3000 - scripted)), undefined, { signal })
    await stayed()
    const shots = []
    const at = []
    const capture = async () => {
      const png = Buffer.from((await page("Page.captureScreenshot", { format: "png", ...clip ? { clip } : {} })).data, "base64")
      await stayed()
      return png
    }
    // Resolve and scroll the selector first. A change of scroll position or
    // layout between separate browser sessions cannot stand in for tap feedback.
    const tap = {}
    const beforeTap = async (point) => {
      const metrics = await page("Page.getLayoutMetrics")
      const layout = metrics.cssLayoutViewport.clientWidth
      if (layout > 480) throw new Error(`The page uses a ${layout}px layout on this phone. Check its viewport meta tag before testing touch.`)
      Object.assign(tap, { x: point.x, y: point.y, layout })
      at.push(Date.now())
      shots.push(await capture())
    }
    // Scripted input runs after the page settles; keys still held when the last frame is
    // taken are released afterwards.
    const held = new Set()
    for (const step of steps) {
      within(step.type === "wait" ? step.ms : 0)
      await act(page, step, held, signal, step === finalInput ? beforeTap : undefined)
    }
    // Without a viewport meta tag a 390px phone can still show a scaled
    // desktop layout. Keep the actual CSS width seen after navigation.
    if (phone) report.phoneLayout = (await page("Page.getLayoutMetrics")).cssLayoutViewport.clientWidth
    const title = await inspectControls(page, report)
    // After the input, which may click what is hidden next, such as a panel's close button. A page
    // whose script breaks the hiding is captured as it is.
    const hidden = hide.length ? matches(hide, (await inPage(page, hideOverlays, { marker: HIDE_MARK, selectors: hide }).catch(() => undefined))?.counts) : undefined
    const clean = overlays === "as-is" ? undefined : await inPage(page, hideOverlays, { marker: SCENE_MARK, selectors: sceneHide, scene: true, share: SCENE_SHARE })
      .catch((error) => ({ counts: [], covering: 0, error: error.message.split("\n")[0].slice(0, 200) }))
    // hideOverlays changes the page only when it hides something.
    const covered = Boolean(clean && (clean.covering || clean.counts.some((count) => count > 0)))
    const scene = covered && overlays === "both" ? await capture() : undefined
    if (scene) await inPage(page, showOverlays, SCENE_MARK)
    // The pixel checks' scope: the region asked for, else the scene when its overlays are hidden.
    const scope = region ? `region ${region.x},${region.y} ${region.w}×${region.h}` : covered && overlays === "scene" ? "scene" : "viewport"
    const motion = trace && await (await import("./motion-run.js")).collect(session, { plan: trace.plan, web: trace.web, mode: trace.mode, inputs: trace.inputs, signal: trace.signal,
      budget: Math.max(1000, Math.min(trace.budget, deadline - Date.now() - 5000)),
      capture: { take: capture, region: scope, ...(trace.fixed ? { fixed: { frames, intervalMs } } : {}), ...(trace.candidate ? { candidate: trace.candidate } : {}) } })
    // Each capture takes time of its own, so the actual moments are measured and reported.
    const timed = motion && motion.mode !== "none" ? 0 : frames
    for (let index = 0; index < timed; index++) {
      if (index) {
        within(intervalMs)
        await timers.setTimeout(intervalMs, undefined, { signal })
      }
      at.push(Date.now())
      shots.push(await capture())
    }
    if (covered && overlays === "scene") await inPage(page, showOverlays, SCENE_MARK)
    const sceneCanvas = Boolean((await page("Runtime.evaluate", { expression: SCENE_CANVAS, returnByValue: true }).catch(() => undefined))?.result?.value)
    // The numbers that go with the frames, before held keys are let go.
    const probed = probe ? await probeScene(page, probe) : undefined
    for (const key of held) await act(page, { type: "up", key }, held)
    const shown = await stayed()
    // Byte-identical captures mean no change at those moments; motion that returns to the
    // same picture by the next capture is not seen.
    const changes = shots.slice(1).map((shot, index) => !shot.equals(shots[index]))
    // A scene-only picture identical to the first frame hid nothing anyone sees, such as an empty overlay layer.
    const same = Boolean(scene?.equals(shots[0]))
    const looked = clean && { asked: overlays, taken: !covered || same ? "as-is" : overlays, ...clean.canvas ? { canvas: clean.canvas } : {}, covering: clean.covering,
      ...sceneHide.length ? { hidden: matches(sceneHide, clean.counts) } : {}, ...same ? { same } : {}, ...clean.error ? { error: clean.error } : {} }
    return { url: shown, requested: url, title: String(title).slice(0, 200), png: shots[0], frames: shots, changes, intervalMs, at: at.map((time) => time - at[0]), width, height, ...pairTap ? { tap } : {},
      ...scale !== 1 ? { scale } : {}, ...region ? { region } : {}, ...hidden ? { hidden } : {}, ...looked ? { overlays: looked } : {}, ...scene && !same ? { scene } : {},
      ...sceneCanvas ? { sceneCanvas } : {}, ...probed ? { probe: probed } : {}, ...started ? { ready: started } : {}, ...motion ? { motion } : {}, ...report }
  })
}

// A view's browser loads the local page and nothing else: it never phones home. Chromium otherwise
// asks Google for the time (clients2.google.com/time, which --disable-background-networking leaves
// on), for optimization hints, and for components: --disable-component-update stops the scheduled
// checks but not a component a feature installs on demand (Debian's Chromium 156 asks
// update.googleapis.com for one at startup), so the updater's server is a closed loopback port.
// Measured in the Linux browser check's container with every request sent to a refusing proxy:
// with these, none in 120 s (release 148's gate caught the reviewer's screenshot browser asking).
const QUIET_BROWSER = Object.freeze(["--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-default-apps",
  "--disable-background-networking", "--disable-component-update", "--component-updater=url-source=http://127.0.0.1:9/", "--disable-sync",
  "--no-pings", "--metrics-recording-only", "--disable-features=NetworkTimeServiceQuerying,OptimizationHints,MediaRouter,Translate"])

/**
 * Opens url in a fresh headless browser with a private, temporary profile, loads it (and waits for
 * ready, as viewApp describes), and resolves what use(session) resolves. session: page(method,
 * params) sends a DevTools command to the page; report holds what the page reported so far (console
 * errors and warnings, uncaught exceptions, failed requests); stayed() resolves the address shown
 * and throws once the top frame has left the local server; started is the ready wait's outcome;
 * loadMs is what loading and the ready wait took; reload() loads the page afresh the same way and
 * resolves its ready wait's outcome (a motion run's numbers-only attempt, src/motion-run.js).
 * The page's load and the ready wait leave reserveMs of the deadline for use. Whatever use does,
 * the browser and its profile are removed afterwards, and a page that left the local server is the
 * reason anything failed. viewApp takes its frames this way, and the motion collector
 * (src/motion-run.js) samples a page's own state.
 */
export async function openPage(url, { browser, width = 1280, height = 800, scale = 1, touch = false, checkInstances = false, deadline, reserveMs = 0, ready, signal }, use) {
  signal?.throwIfAborted()
  const profile = await mkdtemp(path.join(tmpdir(), "nurel-view-"))
  // This temporary profile never needs the user's keychain. On macOS, its
  // cookie key can otherwise wait behind a permission dialog, even on localhost.
  const flags = ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, `--window-size=${width},${height}`,
    ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []), ...QUIET_BROWSER,
    "--mute-audio", "--hide-scrollbars", "--enable-unsafe-swiftshader", "about:blank"]
  const launch = await launchBrowser(browser, flags, { url, profile, signal })
  const child = launch.child
  const left = (address) => new Error(`The page navigated away from the local server to ${address}; nothing was captured`)
  let socket
  let away
  const abort = () => { socket?.close(); launch.kill() }
  signal?.addEventListener("abort", abort, { once: true })
  try {
    signal?.throwIfAborted()
    socket = await devtools(await endpoint(child, deadline), deadline, signal)
    const { targetId } = await socket.send("Target.createTarget", { url: "about:blank" })
    const { sessionId } = await socket.send("Target.attachToTarget", { targetId, flatten: true })
    const page = (method, params) => signal?.aborted ? Promise.reject(signal.reason) : socket.send(method, params, sessionId)
    const report = { consoleErrors: [], consoleWarnings: [], pageErrors: [], failedRequests: [] }
    const add = (list, text) => { if (report[list].length < LIMIT) report[list].push(String(text).slice(0, 300)) }
    const requests = new Map()
    const asset = /\.(?:glb|gltf|fbx|obj|ktx2|hdr|exr|png|jpe?g|webp|avif|gif|svg|mp4|webm|ogg|wav|mp3|wasm|pck|woff2?|ttf|css|m?js)$/i
    const failed = (address, reason, type, main) => {
      const file = address.split(/[?#]/, 1)[0]
      if (/\/favicon\.ico$/i.test(file)) return
      add("failedRequests", `${file}: ${reason}`)
      // A missing image can be replaced silently. Keep the first visual
      // failure even if unrelated telemetry has filled the general log.
      if (type === "Document" && main || ["Image", "Media", "Font", "Stylesheet"].includes(type) || asset.test(file))
        report.visualFailure ??= `${file.slice(0, 180)}: ${reason.slice(0, 240)}`
    }
    // Successful third-party loads matter to offline delivery too. Keep only
    // their origins, even in diagnostics for redirects and failed loads.
    const resource = (address) => {
      if (!/^https?:/i.test(address)) return address
      const target = URL.parse(address)
      if (!target || localHost(target.hostname)) return address
      const origins = report.externalOrigins ??= []
      if (origins.length < LIMIT && !origins.includes(target.origin)) origins.push(target.origin)
      return target.origin
    }
    let landed = url
    socket.on(sessionId, (method, params) => {
      if (method === "Page.frameNavigated" && !params.frame.parentId) {
        landed = params.frame.url
        away ??= isLocal(landed) ? undefined : landed
      }
      // A frame inside the page shows another site as surely as the page itself: an iframe's document
      // (in this renderer, or asked for here when the site runs in a process of its own) must be local
      // too. One the page writes itself (about:blank, srcdoc, data: or blob:) fetches nothing.
      const child = method === "Page.frameNavigated" && params.frame.parentId ? params.frame.url
        : method === "Network.requestWillBeSent" && params.type === "Document" && params.frameId !== targetId ? params.request.url : undefined
      if (child && !/^(?:about|data|blob):/.test(child)) away ??= isLocal(child) ? undefined : child
      // A navigation the page starts itself names its destination before it happens, so
      // leaving is known even when a capture fails while the other site loads. The main
      // frame shares the target's id.
      if (method === "Page.frameRequestedNavigation" && params.frameId === targetId && params.disposition === "currentTab")
        away ??= isLocal(params.url) ? undefined : params.url
      if (method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(params.type))
        add(params.type === "error" ? "consoleErrors" : "consoleWarnings", params.args.map((arg) => arg.value ?? arg.description ?? arg.type).join(" "))
      if (method === "Runtime.exceptionThrown") add("pageErrors", params.exceptionDetails.exception?.description ?? params.exceptionDetails.text)
      if (method === "Log.entryAdded") {
        const entry = params.entry
        // Chromium logs rejected WebGL draws as rendering warnings. Ignore
        // software fallback and readback performance notices, even in WebGL.
        if (entry.source === "rendering" && ["warning", "error"].includes(entry.level) &&
          /^WebGL2?:\s*(?:INVALID_(?:ENUM|VALUE|OPERATION|FRAMEBUFFER_OPERATION)|OUT_OF_MEMORY|CONTEXT_LOST_WEBGL)\b/.test(entry.text)) {
          const message = entry.text.replace(/^WebGL2?:\s*/, "WebGL error: ").slice(0, 300)
          // A bad render loop repeats the same failure hundreds of times.
          if (!report.consoleErrors.includes(message)) add("consoleErrors", message)
          return
        }
        // Network errors are reported once, under failedRequests.
        if (entry.level === "error" && !["console", "network"].includes(entry.source)) add("consoleErrors", entry.text)
      }
      if (method === "Network.requestWillBeSent") requests.set(params.requestId, { url: resource(params.request.url), main: params.frameId === targetId })
      if (method === "Network.loadingFailed" && !params.canceled) {
        const request = requests.get(params.requestId)
        failed(request?.url ?? "request", params.errorText, params.type, request?.main)
      }
      if (method === "Network.loadingFinished" || method === "Network.loadingFailed") requests.delete(params.requestId)
      if (method === "Network.responseReceived" && params.response.status >= 400)
        failed(resource(params.response.url), `HTTP ${params.response.status}`, params.type, params.frameId === targetId)
      // Development servers often return the app shell with HTTP 200 for a missing asset.
      // Fetch/loader failures can be swallowed when the app substitutes a placeholder.
      if (method === "Network.responseReceived" && params.response.status === 200 && params.type !== "Document"
        && params.response.mimeType === "text/html" && asset.test(params.response.url.split(/[?#]/, 1)[0])) {
        const file = resource(params.response.url).split(/[?#]/, 1)[0]
        const hint = URL.canParse(file) && new URL(file).pathname.startsWith("/public/")
          ? "If public is the static root, omit /public/ from the URL. Verify the file in the served checkout."
          : "Verify the file and case in the served checkout, URL base and HTML fallback before regenerating."
        failed(file, `expected an asset but received HTML (HTTP 200). ${hint}`, params.type, false)
      }
    })
    for (const domain of ["Page", "Runtime", "Log", "Network"]) await page(`${domain}.enable`)
    await page("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile: touch })
    // Mobile pages often choose controls once at startup.
    if (touch) await page("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 })
    if (checkInstances) {
      const { inspectInstances } = await import("./webgl-instances.js")
      await page("Page.addScriptToEvaluateOnNewDocument", { source: `(${inspectInstances.toString()})(window.WebGL2RenderingContext?.prototype)` })
    }
    const opened = Date.now()
    const loaded = socket.once(sessionId, "Page.loadEventFired")
    const navigation = await page("Page.navigate", { url }).catch(async (error) => {
      signal?.throwIfAborted()
      if (!/timed out/.test(error.message)) throw error
      throw new Error(`Could not load ${url}: the page never answered. ${await loopbackAnswers(url)}`)
    })
    if (navigation.errorText) throw new Error(`Could not load ${url}: ${navigation.errorText}`)
    // Loading and settling give way to the scripted waits and frame intervals, which run exactly.
    await waitAtMost(loaded, Math.max(0, deadline - Date.now() - 5000 - reserveMs), signal)
    const started = ready && await waitReady(page, ready.expression, Math.min(Date.now() + ready.timeoutMs, deadline - 5000 - reserveMs), signal)
    // A redirect, script or input may take the page elsewhere. Any top-frame navigation away
    // from the local server refuses the whole view, even if the page comes back, because a
    // frame may have shown the other site; the address actually shown is reported.
    const stayed = async () => {
      const shown = (await page("Runtime.evaluate", { expression: "location.href", returnByValue: true })).result?.value ?? landed
      const external = away ?? (isLocal(shown) ? undefined : shown)
      if (external) throw left(external)
      return shown
    }
    const loadMs = Date.now() - opened
    const reload = async () => {
      const again = socket.once(sessionId, "Page.loadEventFired")
      const navigated = await page("Page.navigate", { url })
      if (navigated.errorText) throw new Error(`Could not load ${url}: ${navigated.errorText}`)
      // A url that differs from the shown one only in its fragment, or not at all when it has one,
      // navigates within the document: no request, no new document, no load event (no loaderId).
      // Page.reload then loads it afresh, so the page is url in a new document either way.
      if (!navigated.loaderId) await page("Page.reload", {})
      await waitAtMost(again, Math.max(0, deadline - Date.now() - 5000), signal)
      const restarted = ready && await waitReady(page, ready.expression, Math.min(Date.now() + ready.timeoutMs, deadline - 5000), signal)
      await stayed()
      return restarted
    }
    const result = await use({ page, report, stayed, started, loadMs, reload })
    signal?.throwIfAborted()
    return result
  } catch (error) {
    signal?.throwIfAborted()
    // Whatever failed after the page left the local server, leaving is the reason.
    throw away ? left(away) : error
  } finally {
    signal?.removeEventListener("abort", abort)
    socket?.close()
    launch.kill()
    await waitAtMost(launch.exited, 3000)
    // A helper that outlives the browser (Chromium's network service flushes its state as it goes)
    // writes into the profile while it is removed, so the profile goes once its whole group has.
    await waitGroupGone(child.pid, Date.now() + 5000)
    // A browser helper can keep its inherited stderr open after the browser exits.
    child.stderr.destroy()
    // A failed removal is the view's error. Retries cover a member of another group (a launcher's).
    try { await launch.stop?.() }
    finally { await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
  }
}

// A launcher may finish allocating its resources after cancellation. Join it and its stop before
// releasing the profile; never start its browser after the caller has already cancelled.
async function launchBrowser(browser, flags, { url, profile, signal }) {
  let launch
  try {
    signal?.throwIfAborted()
    launch = typeof browser === "string" ? { command: browser, args: flags } : await browser.launch(flags, { url, signal })
    const command = await headlessExecutable(launch.command, launch.env ? { ...process.env, ...launch.env } : process.env)
    signal?.throwIfAborted()
    // The browser leads a process group of its own, which its helpers (zygote, renderers, GPU and
    // network service) join, so kill() stops every process that may write into the profile.
    // Chromium's crash handler leaves the group, and writes its reports outside the profile.
    const child = spawn(command, launch.args, { env: launch.env ? { ...process.env, ...launch.env } : process.env, stdio: ["ignore", "ignore", "pipe"], detached: true })
    // A group that is already gone answers ESRCH; waitGroupGone confirms the end either way.
    const kill = () => { try { if (child.pid) process.kill(-child.pid, "SIGKILL") } catch {} }
    // A browser that cannot run (not executable, another architecture) ends with "error" and no
    // "exit": without a listener that error would end the process running the view.
    const exited = new Promise((resolve) => { child.once("exit", resolve); child.on("error", resolve) })
    await once(child, "spawn").catch((error) => { throw new Error(`The browser ${command} could not start: ${error.message}`) })
    return { ...launch, child, kill, exited }
  } catch (error) {
    try { await launch?.stop?.() }
    finally { await rm(profile, { recursive: true, force: true }) }
    signal?.throwIfAborted()
    throw error
  }
}

// Wait until the kernel answers that the browser's process group is gone (ESRCH), at most until
// `until`: a member nobody reaps (a container without an init) stays in its group as a zombie.
async function waitGroupGone(pid, until) {
  while (pid && Date.now() < until && !await processGroupGone(pid)) await timers.setTimeout(20)
}

// Stop the losing timeout too: a finished view must not keep a short-lived
// caller alive until its original page-load or browser-exit deadline.
async function waitAtMost(promise, ms, signal) {
  signal?.throwIfAborted()
  const timeout = new AbortController()
  try { return await Promise.race([promise, timers.setTimeout(ms, undefined, { signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal })]) }
  finally { timeout.abort() }
}

// A transparent hit area can intercept its neighbor even when the artwork
// looks correct. Only report peer controls, not intentional modal backdrops.
// This runs inside the page and never clicks or changes the application.
function controlCenters(document, automationProbe) {
  const view = document.defaultView
  const query = 'button, [role="button"], a[href]'
  const hits = []
  const clipped = []
  const label = (node) => node.id ? "#" + node.id.slice(0, 64) : node.tagName
  const width = document.documentElement.clientWidth || view.innerWidth
  const overflow = (document.scrollingElement?.scrollWidth ?? 0) - width
  if (overflow > 1) clipped.push(`page extends ${overflow}px beyond its ${width}px width`)
  for (const node of Array.from(document.querySelectorAll(query)).slice(0, 200)) {
    if (node.matches(":disabled") || node.closest('[inert],[aria-disabled="true"]')
      || !node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue
    const rect = node.getBoundingClientRect()
    const x = Math.floor(rect.left + rect.width / 2)
    const y = Math.floor(rect.top + rect.height / 2)
    if (!rect.width || !rect.height || y < 0 || y >= view.innerHeight) continue
    // Include partial buttons even if their centers are off screen. A carousel
    // can intentionally show the edge of its next item.
    if (clipped.length < 5 && rect.right > 0 && rect.left < width && (rect.left < -1 || rect.right > width + 1)) {
      let parent = node.parentElement
      while (parent && parent !== document.scrollingElement) {
        if (parent.scrollWidth > parent.clientWidth && ["auto", "scroll"].includes(view.getComputedStyle(parent).overflowX)) break
        parent = parent.parentElement
      }
      if (!parent || parent === document.scrollingElement)
        clipped.push(`${label(node)} at y=${y} spans x=${Math.floor(rect.left)}…${Math.ceil(rect.right)} in 0…${width}`)
    }
    if (x < 0 || x >= view.innerWidth) continue
    const hit = document.elementFromPoint(x, y)?.closest(query)
    if (hit && node !== hit && node.parentElement === hit.parentElement) {
      hits.push(`${label(node)} center (${x}, ${y}) hits ${label(hit)}`)
      if (hits.length === 5) break
    }
  }
  // A HUD can fit the viewport by shrinking its labels until they are hard
  // to read. Sample actual text runs in this same page inspection. Report
  // only locations and CSS sizes, never user text or a pass/fail verdict.
  const small = new Map()
  if (document.body && width <= 480) {
    const words = document.createTreeWalker(document.body, view.NodeFilter.SHOW_TEXT)
    const range = document.createRange()
    const selector = (node) => node?.id ? label(node) : /^[\w-]{1,48}$/.test(node?.classList[0] ?? "") ? "." + node.classList[0] : undefined
    for (let i = 0; i < 240; i++) {
      const text = words.nextNode()
      if (!text) break
      const node = text.parentElement
      if (!node || text.length > 512 || !/[\p{L}\p{N}].*[\p{L}\p{N}]/u.test(text.data) ||
        !node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue
      const style = view.getComputedStyle(node)
      const size = Number.parseFloat(style.fontSize)
      if (!(size > 0 && size < 11) || style.clip !== "auto" || style.clipPath !== "none") continue
      range.selectNodeContents(text)
      const rect = range.getClientRects()[0]
      if (!rect || rect.height < 3 || rect.height > 14 || rect.bottom <= 0 || rect.top >= view.innerHeight || rect.right <= 0 || rect.left >= width) continue
      const key = selector(node) ?? [selector(node.parentElement), node.localName].filter(Boolean).join(" ")
      if (!small.has(key) || size < small.get(key)) small.set(key, size)
    }
  }
  const tiny = [...small].sort((a, b) => a[1] - b[1]).slice(0, 5).map(([key, size]) => `${key} at ${Number(size.toFixed(1))}px`)
  // Keep source in the page. Only flag inline play probes that also identify
  // the test browser. Analytics in a separate script is unrelated to play.
  const automation = "__nurelPlay" in view && [...document.scripts].slice(0, 64).some((script) => {
    if (script.src || script.type && !/^(?:module|(?:text|application)\/javascript)$/i.test(script.type)) return false
    return automationProbe(script.text)
  })
  return { title: document.title, hits, clipped, tiny, automation }
}

// Shared with the built-in preview for directly linked scripts.
export function automationProbe(source) {
  return source.includes("__nurelPlay") && /\bnavigator\s*(?:\??\.\s*webdriver\b|\[\s*["']webdriver["']\s*\])|\bHeadlessChrome\b/.test(source)
}

export async function inspectControls(page, report) {
  const response = await page("Runtime.evaluate", { expression: `(${controlCenters})(document, ${automationProbe})`, returnByValue: true, timeout: 1000 })
  const result = response.result?.value
  if (result?.automation && !report.automation) {
    report.automation = true
    report.consoleWarnings.push("The play probe checks for browser automation. Capture normal behavior with the same rules for every player.")
  }
  for (const [issue, items] of [["overlapping controls", result?.hits], ["horizontal clipping", result?.clipped], ["small phone text", result?.tiny]]) {
    if (!Array.isArray(items) || !items.length || report.consoleWarnings.length >= 20) continue
    const warning = `Check ${issue}. ` + items.join(", ").slice(0, 800)
    if (!report.consoleWarnings.includes(warning)) report.consoleWarnings.push(warning)
  }
  return result?.title ?? ""
}

const KEYS = {
  Enter: [13, "Enter", "\r"], Escape: [27, "Escape"], Tab: [9, "Tab"], Backspace: [8, "Backspace"], Space: [32, "Space", " "], " ": [32, "Space", " "],
  Home: [36, "Home"], End: [35, "End"], PageUp: [33, "PageUp"], PageDown: [34, "PageDown"],
  ArrowUp: [38, "ArrowUp"], ArrowDown: [40, "ArrowDown"], ArrowLeft: [37, "ArrowLeft"], ArrowRight: [39, "ArrowRight"],
  Shift: [16, "ShiftLeft"], Control: [17, "ControlLeft"], Alt: [18, "AltLeft"], Meta: [91, "MetaLeft"],
}
const MODIFIERS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 }
// Other names for those keys, in any case, as agents write them (Right, ESC, ctrl, return).
const ALIASES = { right: "ArrowRight", left: "ArrowLeft", up: "ArrowUp", down: "ArrowDown", arrowright: "ArrowRight", arrowleft: "ArrowLeft", arrowup: "ArrowUp", arrowdown: "ArrowDown",
  home: "Home", end: "End", pageup: "PageUp", pagedown: "PageDown",
  enter: "Enter", return: "Enter", escape: "Escape", esc: "Escape", space: "Space", spacebar: "Space", tab: "Tab", backspace: "Backspace",
  shift: "Shift", control: "Control", ctrl: "Control", alt: "Alt", option: "Alt", meta: "Meta", cmd: "Meta", command: "Meta" }

// Up to 20 steps: press, down or up a key, click or tap a point or element, type text, or wait. Resolves them with
// each key by its own name (an alias such as Right or esc becomes ArrowRight or Escape). The motion
// collector (src/motion-run.js) checks a scenario's keys and clicks with it too.
export function checkActions(actions) {
  if (!Array.isArray(actions) || actions.length > 20) throw new Error("actions must be a list of at most 20 steps")
  for (const step of actions) {
    if (!step || !["press", "down", "up", "click", "tap", "type", "wait"].includes(step.type)) throw new Error("Each action needs type press, down, up, click, tap, type or wait")
    if (["press", "down", "up"].includes(step.type) && !keyOf(keyName(step.key))) throw new Error(`Unknown key ${step.key}; use a letter, digit, Space, Enter, Escape, Tab, Backspace, Home, End, PageUp, PageDown, an arrow (ArrowRight or Right), Shift, Control, Alt or Meta`)
    if (step.selector !== undefined) {
      if (!["click", "tap"].includes(step.type) || step.x !== undefined || step.y !== undefined) throw new Error("Use selector only for a click without coordinates or a tap without coordinates")
      if (typeof step.selector !== "string" || !step.selector.trim() || step.selector.length > 200 || /[{}\0\r\n]/.test(step.selector))
        throw new Error(`${step.type} needs a CSS selector of at most 200 characters without braces or line breaks`)
      continue
    }
    if (["click", "tap"].includes(step.type) && ![step.x, step.y].every((value) => Number.isInteger(value) && value >= 0 && value <= 4000)) throw new Error(`${step.type} needs integer x and y or a CSS selector`)
    if (step.type === "type" && (typeof step.text !== "string" || !step.text || step.text.length > 200)) throw new Error("type needs text of at most 200 characters")
    if (step.type === "wait" && !(Number.isInteger(step.ms) && step.ms >= 0 && step.ms <= 5000)) throw new Error("wait needs ms between 0 and 5000")
  }
  return actions.map((step) => ["press", "down", "up"].includes(step.type) ? { ...step, key: keyName(step.key) } : step)
}

// A key's own name: one of KEYS, a letter or a digit as given, else an alias's key.
function keyName(key) {
  if (typeof key !== "string" || Object.hasOwn(KEYS, key) || key.length === 1) return key
  return Object.hasOwn(ALIASES, key.toLowerCase()) ? ALIASES[key.toLowerCase()] : key
}

// The capture's checked options, refused before a browser starts: up to 20 selectors to hide (and
// as many to hide in the scene-only look), a scale of 1-3, and a region inside the viewport. The
// longest side captured stays within 4096 px, which vision models shrink anyway. Resolves the
// screenshot clip for region, else undefined.
function checkCapture({ hide, sceneHide, scale, region, width, height }) {
  for (const [name, selectors] of [["hide", hide], ["sceneHide", sceneHide]])
    if (!Array.isArray(selectors) || selectors.length > 20 || selectors.some((selector) => typeof selector !== "string" || !selector.trim() || selector.length > 200 || /[{}\0\r\n]/.test(selector)))
      throw new Error(`${name} is a list of at most 20 CSS selectors, each at most 200 characters, without braces or line breaks`)
  if (typeof scale !== "number" || !(scale >= 1 && scale <= 3)) throw new Error("scale must be 1-3")
  if (region !== undefined && !(["x", "y", "w", "h"].every((key) => Number.isInteger(region?.[key])) && region.x >= 0 && region.y >= 0 && region.w >= 16 && region.h >= 16
    && region.x + region.w <= width && region.y + region.h <= height))
    throw new Error(`region is x, y, w and h in whole CSS pixels inside the ${width}×${height} viewport, at least 16×16`)
  const longest = Math.max(region?.w ?? width, region?.h ?? height) * scale
  if (longest > 4096) throw new Error(`The capture would be ${Math.round(longest)} px on its longest side; keep it within 4096 px with a smaller scale or a region`)
  return region && { x: region.x, y: region.y, width: region.w, height: region.h, scale: 1 }
}

/**
 * Hides a page's overlays with one style sheet marked by `marker`, leaving the page's own elements
 * untouched but for that attribute on the scene's. It runs in the page from its source text, so it
 * uses nothing from outside itself: viewApp evaluates it there, and the unit tests run it on a model
 * of a page. selectors are CSS selectors hidden with everything inside them. scene also hides every
 * element except the largest visible canvas and the elements that contain it, when that canvas
 * shows at least `share` of the viewport and something visible lies over it; with scene, a selector
 * that matches nothing adds no rule, so the page changes only when something is hidden. Hidden by
 * visibility, so the layout and the canvas's size stay, with transitions off so a fading panel is
 * gone at once. Returns each selector's match count (-1 when it is not CSS), how many visible
 * elements cover the canvas, and the canvas; showOverlays(document, marker) takes it all back.
 */
export function hideOverlays(document, { marker, selectors = [], scene = false, share = 1 }) {
  const view = document.defaultView
  const screen = { left: 0, top: 0, right: view.innerWidth, bottom: view.innerHeight }
  const inside = (rect, frame) => ({ left: Math.max(rect.left, frame.left), top: Math.max(rect.top, frame.top), right: Math.min(rect.right, frame.right), bottom: Math.min(rect.bottom, frame.bottom) })
  const area = (rect) => Math.max(0, rect.right - rect.left) * Math.max(0, rect.bottom - rect.top)
  const shown = (element) => element.checkVisibility ? element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) : element.getClientRects().length > 0
  const canvas = scene ? [...document.querySelectorAll("canvas")].filter(shown).map((element) => ({ element, rect: inside(element.getBoundingClientRect(), screen) }))
    .sort((a, b) => area(b.rect) - area(a.rect)).find((item) => area(item.rect) >= share * area(screen)) : undefined
  const kept = []
  for (let element = canvas?.element; element; element = element.parentElement) kept.push(element)
  const covering = canvas ? [...document.querySelectorAll("body *")].filter((element) => !kept.includes(element) && shown(element) && area(inside(element.getBoundingClientRect(), canvas.rect)) > 0).length : 0
  const counts = selectors.map((selector) => {
    try { return document.querySelectorAll(selector).length } catch { return -1 }
  })
  // The kept elements stay visible, and so would their own ::before and ::after, such as a HUD drawn in body::after.
  const rules = [...covering ? [`:not([${marker}]), [${marker}]::before, [${marker}]::after`] : [],
    ...selectors.filter((_, index) => counts[index] > (scene ? 0 : -1)).map((selector) => `:is(${selector}), :is(${selector}) *`)]
  if (rules.length) {
    if (covering) kept.forEach((element) => element.setAttribute(marker, ""))
    const style = document.createElement("style")
    style.setAttribute(marker, "")
    style.textContent = rules.map((rule) => `${rule} { visibility: hidden !important; transition: none !important; }`).join("\n")
    ;(document.head ?? document.documentElement).append(style)
  }
  return { counts, covering, ...canvas ? { canvas: { width: Math.round(canvas.rect.right - canvas.rect.left), height: Math.round(canvas.rect.bottom - canvas.rect.top),
    share: Math.round(area(canvas.rect) / area(screen) * 100) / 100 } } : {} }
}

/** Takes back what hideOverlays(document, { marker }) did: its style sheet and its marks. Runs in the page as that does. */
export function showOverlays(document, marker) {
  document.querySelectorAll(`style[${marker}]`).forEach((style) => style.remove())
  document.querySelectorAll(`[${marker}]`).forEach((element) => element.removeAttribute(marker))
}

// Runs a page function (hideOverlays, showOverlays) in the page with the document and these
// arguments, then lets two animation frames paint what it changed before a capture; a page that
// draws no frames waits at most 200 ms. Resolves what it returns; what it throws rejects.
async function inPage(page, fn, ...args) {
  const expression = `(async () => {
    const result = (${fn})(document, ${args.map((arg) => JSON.stringify(arg)).join(", ")})
    await Promise.race([new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))), new Promise((done) => setTimeout(done, 200))])
    return result
  })()`
  const evaluated = await page("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
  if (evaluated.exceptionDetails) throw new Error(evaluated.exceptionDetails.exception?.description ?? evaluated.exceptionDetails.text)
  return evaluated.result?.value
}

// Polls a page's ready expression until it gives true, or a string (why the page cannot start), or
// until passes: { ms }, { ms, failed } or { ms, timedOut: true }. An evaluation that fails counts as not yet.
async function waitReady(page, expression, until, signal) {
  const started = Date.now()
  for (;;) {
    signal?.throwIfAborted()
    const value = (await page("Runtime.evaluate", { expression, returnByValue: true }).catch(() => undefined))?.result?.value
    if (value === true) return { ms: Date.now() - started }
    if (typeof value === "string" && value.trim()) return { ms: Date.now() - started, failed: value.trim().slice(0, 500) }
    if (Date.now() >= until) return { ms: Date.now() - started, timedOut: true }
    await timers.setTimeout(Math.min(250, Math.max(1, until - Date.now())), undefined, { signal })
  }
}

// The project's probe expression evaluated in the page: { value } with its JSON, { error } when it
// throws, does not compile, gives nothing JSON holds or takes over PROBE_MS, or { truncated, chars }
// with the first PROBE_CHARS of a longer JSON text. The evaluation's own timeout stops a synchronous loop.
async function probeScene(page, expression) {
  // A line break before the closing parenthesis ends a trailing // comment in the expression.
  const source = `Promise.race([(async () => { const text = JSON.stringify(await (${expression}\n)); return text === undefined ? null : { text: text.slice(0, ${PROBE_CHARS}), chars: text.length } })(),
    new Promise((_, fail) => setTimeout(() => fail(new Error("no answer within ${PROBE_MS} ms")), ${PROBE_MS}))])`
  const evaluated = await page("Runtime.evaluate", { expression: source, returnByValue: true, awaitPromise: true, timeout: PROBE_MS })
    .catch((error) => ({ exceptionDetails: { text: `it was stopped after ${PROBE_MS} ms or failed in the browser (${error.message})` } }))
  if (evaluated.exceptionDetails) return { error: String(evaluated.exceptionDetails.exception?.description ?? evaluated.exceptionDetails.text).split("\n")[0].slice(0, 300) }
  const answer = evaluated.result?.value
  if (!answer) return { error: "it gave nothing JSON can hold (undefined or a function)" }
  return answer.chars <= PROBE_CHARS ? { value: JSON.parse(answer.text) } : { truncated: answer.text, chars: answer.chars }
}

// Each selector with its match count: 0 means it hid nothing, invalid that the browser does not read it as CSS.
function matches(selectors, counts = []) {
  return selectors.map((selector, index) => counts[index] === -1 ? { selector, invalid: true } : { selector, matched: counts[index] ?? 0 })
}

function keyOf(key) {
  if (typeof key !== "string") return
  if (Object.hasOwn(KEYS, key)) return { key: key === "Space" ? " " : key, code: KEYS[key][1], keyCode: KEYS[key][0], text: KEYS[key][2] }
  if (/^[a-zA-Z]$/.test(key)) return { key, code: `Key${key.toUpperCase()}`, keyCode: key.toUpperCase().charCodeAt(0), text: key }
  if (/^\d$/.test(key)) return { key, code: `Digit${key}`, keyCode: key.charCodeAt(0), text: key }
}

// Serialized into the browser for both screenshots and journey assertions.
export function visibleElement(node) {
  const window = node.ownerDocument.defaultView
  const rect = node.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth
    && node.checkVisibility({ opacityProperty: true, visibilityProperty: true })
}

// Resolve at the moment of input, after any earlier actions have changed the page.
// Selectors are data. Only these fixed functions run in the page.
export async function clickPoint(page, selector) {
  const expression = `(${locateTarget})(window,${JSON.stringify(selector)},${visibleElement})`
  const result = await page("Runtime.evaluate", { expression, returnByValue: true, timeout: 1000 })
  if (result.exceptionDetails || !result.result?.value) return { error: `Cannot observe click target ${selector}. Check the CSS selector.` }
  return result.result.value
}

function locateTarget(window, selector, visible) {
  const found = Array.from(window.document.querySelectorAll(selector)).filter(visible)
  // Phone controls can be below the fold. Only scroll a unique rendered
  // target on the vertical axis. Never expose clipped or hidden content.
  if (!found.length) {
    const targets = Array.from(window.document.querySelectorAll(selector)).filter((element) => {
      const rect = element.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0 && element.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    })
    if (targets.length === 1) {
      const target = targets[0]
      const rect = target.getBoundingClientRect()
      const root = window.document.scrollingElement
      if (rect.left >= 0 && rect.right <= window.innerWidth && root.scrollHeight > window.innerHeight
        && ![root, window.document.body].some((element) => ["hidden", "clip"].includes(window.getComputedStyle(element).overflowY))) {
        window.scrollBy({ top: rect.top + (rect.height - window.innerHeight) / 2, behavior: "instant" })
        if (visible(target)) found.push(target)
      }
    }
  }
  if (found.length !== 1) return { error: `${selector} matched ${found.length} visible elements, expected one` }
  const node = found[0]
  if (node.closest('[hidden],[aria-hidden="true"]')) return { error: `${selector} is hidden` }
  if (node.matches(":disabled") || node.closest('[inert],[aria-disabled="true"]')) return { error: `${selector} is disabled` }
  const rect = node.getBoundingClientRect()
  const x = Math.floor((Math.max(0, rect.left) + Math.min(window.innerWidth, rect.right)) / 2)
  const y = Math.floor((Math.max(0, rect.top) + Math.min(window.innerHeight, rect.bottom)) / 2)
  return node.contains(window.document.elementFromPoint(x, y)) ? { x, y } : { error: `${selector} is covered at (${x}, ${y})` }
}

// The browser only reports held modifiers that each event names, so every key and click
// carries the held Shift, Control, Alt and Meta, as a keyboard would. One step that checkActions
// resolved; held is the set of keys held down so far, which the caller releases at the end.
export async function act(page, step, held, signal, beforeTap) {
  const modifiers = () => [...held].reduce((sum, name) => sum | (MODIFIERS[name] ?? 0), 0)
  if (step.type === "wait") return timers.setTimeout(step.ms, undefined, { signal })
  if (step.type === "type") return page("Input.insertText", { text: step.text })
  if (step.type === "click" || step.type === "tap") {
    const point = step.selector ? await clickPoint(page, step.selector) : step
    if (point.error) throw new Error(point.error)
    signal?.throwIfAborted()
    if (step.type === "tap") {
      await beforeTap?.(point)
      signal?.throwIfAborted()
      await page("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: point.x, y: point.y }], modifiers: modifiers() })
      await page("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [], modifiers: modifiers() })
      return
    }
    for (const type of ["mousePressed", "mouseReleased"]) await page("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, button: "left", clickCount: 1, modifiers: modifiers() })
    return
  }
  const key = keyOf(step.key)
  if (step.type !== "up") held.add(step.key)
  // Shift capitalises a letter; with Control, Alt or Meta held a key types nothing.
  const name = modifiers() & MODIFIERS.Shift && /^[a-z]$/i.test(key.key) ? key.key.toUpperCase() : key.key
  const text = modifiers() & (MODIFIERS.Control | MODIFIERS.Alt | MODIFIERS.Meta) ? undefined : name.length === 1 && key.text ? name : key.text
  const event = { key: name, code: key.code, windowsVirtualKeyCode: key.keyCode, nativeVirtualKeyCode: key.keyCode }
  // Editing shortcuts are the operating system's job and do not run from synthetic keys on
  // macOS; select all is named explicitly so Control+A or Meta+A works everywhere.
  const commands = modifiers() & (MODIFIERS.Control | MODIFIERS.Meta) && name.toLowerCase() === "a" ? ["selectAll"] : []
  if (step.type !== "up") await page("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...event, modifiers: modifiers(), ...(text ? { text } : {}), commands })
  if (step.type === "down") return
  held.delete(step.key)
  await page("Input.dispatchKeyEvent", { type: "keyUp", ...event, modifiers: modifiers() })
}

// The browser prints its DevTools address on stderr once it listens; one in a container listens on
// every address there, published on this machine's loopback. A browser that exits first says why
// in its last line, such as a shared library it cannot load.
function endpoint(child, deadline) {
  return new Promise((resolve, reject) => {
    let text = ""
    const timer = setTimeout(() => reject(new Error("The browser did not start its DevTools endpoint in time")), Math.max(1000, deadline - Date.now()))
    child.stderr.on("data", (chunk) => {
      text = (text + chunk).slice(-4000)
      const found = /DevTools listening on (ws:\/\/\S+)/.exec(text)
      if (found) { clearTimeout(timer); resolve(found[1].replace(/^ws:\/\/0\.0\.0\.0:/, "ws://127.0.0.1:")) }
    })
    child.once("error", (error) => { clearTimeout(timer); reject(error) })
    child.once("exit", (code) => {
      clearTimeout(timer)
      const reason = text.trim().split("\n").filter((line) => line.trim()).at(-1)?.trim().slice(0, 400)
      reject(new Error(`The browser exited (${code}) before it was ready${reason ? `: ${reason}` : ""}`))
    })
  })
}

// A minimal DevTools protocol client over Node's WebSocket. Every wait is bounded by the
// deadline: the handshake, each command, and anything pending when the socket closes.
function devtools(url, deadline, signal) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const pending = new Map()
    const listeners = new Map()
    let next = 0
    const handshake = setTimeout(() => { ws.close(); reject(new Error("The browser did not accept a DevTools connection in time")) }, Math.max(1000, deadline - Date.now()))
    const abort = () => { ws.close(); fail(signal.reason) }
    const fail = (error) => {
      signal?.removeEventListener("abort", abort)
      clearTimeout(handshake)
      reject(error)
      for (const [id, entry] of pending) { pending.delete(id); clearTimeout(entry.timer); entry.reject(error) }
    }
    ws.addEventListener("error", () => fail(new Error("Could not connect to the browser")))
    ws.addEventListener("close", () => fail(new Error("The browser closed its DevTools connection")))
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data))
      if (message.id !== undefined && pending.has(message.id)) {
        const entry = pending.get(message.id)
        pending.delete(message.id)
        clearTimeout(entry.timer)
        return message.error ? entry.reject(new Error(message.error.message)) : entry.resolve(message.result ?? {})
      }
      for (const listener of listeners.get(message.sessionId ?? "") ?? []) listener(message.method, message.params ?? {})
    })
    ws.addEventListener("open", () => { signal?.removeEventListener("abort", abort); clearTimeout(handshake); resolve({
      send(method, params = {}, sessionId) {
        const id = ++next
        return new Promise((done, failed) => {
          const timer = setTimeout(() => { if (pending.delete(id)) failed(new Error(`${method} timed out`)) }, Math.max(1000, deadline - Date.now()))
          pending.set(id, { resolve: done, reject: failed, timer })
          ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
        })
      },
      on(sessionId, listener) { listeners.set(sessionId, [...(listeners.get(sessionId) ?? []), listener]) },
      once(sessionId, method) { return new Promise((done) => this.on(sessionId, (name, params) => { if (name === method) done(params) })) },
      close() { ws.close() },
    }) })
    signal?.addEventListener("abort", abort, { once: true })
    if (signal?.aborted) abort()
  })
}

// Why a local page never answered. localhost may resolve to 127.0.0.1 or ::1, and on many
// machines another program owns a common port on one of them while the app listens on the
// other; the browser then waits on a listener that never speaks HTTP.
export async function loopbackAnswers(url, get = http.get) {
  const target = new URL(url)
  if (target.protocol !== "http:") return "Check that the app is running at this address."
  const port = Number(target.port || 80)
  const results = await Promise.all(["127.0.0.1", "::1"].map((host) => new Promise((resolve) => {
    const request = get({ host, port, path: `${target.pathname}${target.search}`, timeout: 3000 }, (response) => {
      finish(`HTTP ${response.statusCode}`)
      response.destroy()
    })
    // Socket inactivity resets on incoming bytes; incomplete headers must not
    // extend the total diagnostic deadline or delay the browser's cleanup.
    const timer = setTimeout(() => finish("no HTTP answer within 3 s"), 3000)
    const finish = (answer) => {
      clearTimeout(timer)
      resolve(answer)
      request.destroy()
    }
    request.on("timeout", () => finish("no HTTP answer within 3 s"))
    request.on("error", (error) => finish(error.code ?? error.message))
  }).catch((error) => error.code ?? error.message)))
  return `127.0.0.1:${port} gave ${results[0]}; [::1]:${port} gave ${results[1]}. If one of them is not your app, another program owns that port: run the app on an uncommon free port (not 3000, 5000, 5173, 8000 or 8080) and open the address that answers.`
}
