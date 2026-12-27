import { test } from "node:test"
import assert from "node:assert/strict"
import { PALETTE, blockMode, blockRows, clearImageSequence, fitCells, imageProtocol, imageSequence, nearest256, scaleImage, truecolorTerminal } from "../src/ui/halfblock.js"
import { ago, citedShots, findingRefs, galleryRows, imageInfo, isImagePath, pictureStep, shotDetails, viewerLayout, SHOT_PATH } from "../src/ui/image-model.js"

test("a picture the terminal drew is taken away whenever nothing drawable is selected, and drawn again where it moved", () => {
  const bytes = new Uint8Array(4)
  const drawn = { x: 2, y: 3, columns: 10, rows: 5, bytes }
  assert.deepEqual(pictureStep({ drawn, wanted: undefined }), { clear: true, draw: false }, "loading, failed, not a PNG under Kitty, or no shot left")
  assert.deepEqual(pictureStep({ drawn: undefined, wanted: undefined }), { clear: false, draw: false })
  assert.deepEqual(pictureStep({ drawn, wanted: { columns: 10, rows: 5 } }), { clear: false, draw: false }, "the same size waits for the replacement, without a flicker")
  assert.deepEqual(pictureStep({ drawn, wanted: { columns: 12, rows: 5 } }), { clear: true, draw: false }, "another size goes at once")
  assert.deepEqual(pictureStep({ drawn, wanted: { columns: 10, rows: 5 }, covered: true }), { clear: true, draw: false }, "a dialog over it")
  assert.deepEqual(pictureStep({ drawn, wanted: { ...drawn } }), { clear: false, draw: false }, "where it is: nothing to do")
  assert.deepEqual(pictureStep({ drawn, wanted: { ...drawn, x: 30 } }), { clear: true, draw: true }, "moved without a resize: drawn at its new cells")
  assert.deepEqual(pictureStep({ drawn, wanted: { ...drawn, bytes: new Uint8Array(4) } }), { clear: true, draw: true }, "another picture of the same size")
  assert.deepEqual(pictureStep({ drawn: undefined, wanted: { ...drawn } }), { clear: false, draw: true })
  assert.deepEqual(pictureStep({ drawn: undefined, wanted: { ...drawn }, covered: true }), { clear: false, draw: false })
})

// An RGBA image from a function of x and y.
const image = (width, height, color) => ({ width, height, data: Uint8Array.from(Array.from({ length: width * height }, (_, index) => color(index % width, Math.floor(index / width))).flat()) })

test("a picture is fitted to its cells with its aspect kept, two square pixels a cell, never enlarged", () => {
  assert.deepEqual(fitCells(1280, 800, 80, 25), { columns: 80, rows: 25 })
  assert.deepEqual(fitCells(1280, 800, 200, 25), { columns: 80, rows: 25 })
  assert.deepEqual(fitCells(800, 1280, 80, 20), { columns: 25, rows: 20 })
  assert.deepEqual(fitCells(10, 6, 80, 40), { columns: 10, rows: 3 })
  assert.deepEqual(fitCells(4000, 10, 30, 10), { columns: 30, rows: 1 })
})

test("scaling averages every source pixel into the one it falls in, over the background where transparent", () => {
  const checker = image(4, 2, (x) => x % 2 ? [255, 255, 255, 255] : [0, 0, 0, 255])
  assert.deepEqual([...scaleImage(checker, 2, 1)], [128, 128, 128, 128, 128, 128])
  const clear = image(2, 2, () => [255, 0, 0, 0])
  assert.deepEqual([...scaleImage(clear, 1, 1, [10, 20, 30])], [10, 20, 30])
  const half = image(1, 1, () => [200, 100, 0, 128])
  assert.deepEqual([...scaleImage(half, 1, 1, [0, 0, 0])], [100, 50, 0])
  // A picture smaller than its pixels: each takes the source pixel under its center, none is left black.
  assert.deepEqual([...scaleImage(image(2, 1, (x) => x ? [0, 0, 255, 255] : [255, 0, 0, 255]), 4, 1)], [255, 0, 0, 255, 0, 0, 0, 0, 255, 0, 0, 255])
  assert.deepEqual([...scaleImage(image(1, 3, (x, y) => [y * 100, 0, 0, 255]), 1, 4)].filter((_, index) => index % 3 === 0), [0, 100, 200, 200], "an odd-height picture keeps its last row")
})

test("half blocks put the top pixel in the glyph and the bottom one behind it, equal neighbours merged", () => {
  const stripes = image(4, 4, (x, y) => y < 2 ? [255, 0, 0, 255] : [0, 0, 255, 255])
  const exact = blockRows(stripes, { columns: 4, rows: 2, truecolor: true, blocks: "half" })
  assert.equal(exact.columns, 4)
  assert.deepEqual(exact.rows, [[{ text: "▀▀▀▀", fg: "#ff0000", bg: "#ff0000" }], [{ text: "▀▀▀▀", fg: "#0000ff", bg: "#0000ff" }]])
  const split = blockRows(image(2, 2, (x, y) => y ? [0, 0, 0, 255] : x ? [255, 255, 255, 255] : [255, 0, 0, 255]), { columns: 2, rows: 1, truecolor: true, blocks: "half" })
  assert.deepEqual(split.rows, [[{ text: "▀", fg: "#ff0000", bg: "#000000" }, { text: "▀", fg: "#ffffff", bg: "#000000" }]])
  // Without 24-bit color each pixel takes the nearest fixed palette color.
  const near = blockRows(image(1, 2, (x, y) => y ? [250, 3, 4, 255] : [120, 121, 119, 255]), { columns: 1, rows: 1, truecolor: false, blocks: "half" })
  assert.deepEqual(near.rows, [[{ text: "▀", fg: PALETTE[nearest256(120, 121, 119)], bg: PALETTE[196] }]])
})

test("a quadrant cell takes the split of its four pixels whose two colors fit them best, the smaller part in the glyph", () => {
  // One cell of 2×2 pixels, given as gray levels: top left, top right, bottom left, bottom right.
  const cell = (levels, truecolor = true) => blockRows(image(2, 2, (x, y) => { const level = levels[y * 2 + x]; return [level, level, level, 255] }), { columns: 1, rows: 1, truecolor }).rows[0]
  const gray = (level) => `#${level.toString(16).padStart(2, "0").repeat(3)}`
  assert.deepEqual(cell([90, 90, 90, 90]), [{ text: "▀", fg: gray(90), bg: gray(90) }], "one color: drawn as half blocks draw it")
  assert.deepEqual(cell([255, 255, 0, 0]), [{ text: "▀", fg: gray(255), bg: gray(0) }])
  assert.deepEqual(cell([255, 0, 255, 0]), [{ text: "▌", fg: gray(255), bg: gray(0) }])
  assert.deepEqual(cell([255, 0, 0, 255]), [{ text: "▚", fg: gray(255), bg: gray(0) }])
  assert.deepEqual(cell([200, 0, 0, 0]), [{ text: "▘", fg: gray(200), bg: gray(0) }])
  assert.deepEqual(cell([0, 200, 0, 0]), [{ text: "▝", fg: gray(200), bg: gray(0) }])
  assert.deepEqual(cell([0, 0, 200, 0]), [{ text: "▖", fg: gray(200), bg: gray(0) }])
  assert.deepEqual(cell([10, 10, 10, 200]), [{ text: "▗", fg: gray(200), bg: gray(10) }], "the corner apart, never the three around it")
  // Each split's error is the squared distance of the pixels to their part's mean: here the bottom
  // right corner apart (error 7400) beats it alone at the top left (15050) and the halves (15512).
  assert.deepEqual(cell([0, 100, 110, 255]), [{ text: "▗", fg: gray(255), bg: gray(70) }])
  // Noise around a horizontal edge still splits it there, each half its mean.
  assert.deepEqual(cell([200, 210, 10, 20]), [{ text: "▀", fg: gray(205), bg: gray(15) }])
  // Without 24-bit color the two colors take the nearest fixed palette colors.
  assert.deepEqual(cell([255, 0, 255, 0], false), [{ text: "▌", fg: PALETTE[231], bg: PALETTE[16] }])
})

test("quadrant blocks show twice the columns of pixels in the same cells, averaged down once", () => {
  // Four columns, red, green, blue, white, in two cells: half blocks average pairs, quadrants keep each.
  const columns = image(4, 2, (x) => [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [255, 255, 255, 255]][x])
  assert.deepEqual(blockRows(columns, { columns: 2, rows: 1, truecolor: true, blocks: "half" }).rows, [[{ text: "▀", fg: "#808000", bg: "#808000" }, { text: "▀", fg: "#8080ff", bg: "#8080ff" }]])
  assert.deepEqual(blockRows(columns, { columns: 2, rows: 1, truecolor: true }).rows, [[{ text: "▌", fg: "#ff0000", bg: "#00ff00" }, { text: "▌", fg: "#0000ff", bg: "#ffffff" }]])
  // A 1280×800 screenshot zoomed in a 180×50 terminal: 147×46 cells, 294×92 pixels.
  const shot = image(1280, 800, (x, y) => [x % 256, y % 256, (x + y) % 256, 255])
  const zoomed = blockRows(shot, { columns: 176, rows: 46, truecolor: true })
  assert.deepEqual([zoomed.columns, zoomed.rows.length], [147, 46])
  assert.ok(zoomed.rows.every((row) => row.reduce((cells, run) => cells + [...run.text].length, 0) === 147))
  assert.ok(zoomed.rows.flat().every((run) => /^[▀▌▚▘▝▖▗]+$/.test(run.text)), "only glyphs that draw the smaller part")
})

test("the viewer puts a shot's record where the picture comes out larger, and zoomed shows the picture alone", () => {
  const record = Array.from({ length: 10 }, (_, index) => ({ label: `l${index}`, text: "a short line", tone: "text" }))
  const wide = { width: 1280, height: 800 }
  // /screens in a 180×50 terminal: a wide picture beside a record would leave rows empty, so the
  // record goes below it, starting right under the fitted picture.
  const below = viewerLayout({ width: 117, height: 46, size: wide, details: record })
  assert.deepEqual(below, { beside: false, picture: { columns: 117, rows: 34 }, details: { width: 117, height: 11 } })
  assert.deepEqual(fitCells(1280, 800, below.picture.columns, below.picture.rows), { columns: 109, rows: 34 })
  // A tall picture is larger beside the record.
  assert.equal(viewerLayout({ width: 117, height: 46, size: { width: 800, height: 1280 }, details: record }).beside, true)
  // A record too long to fit below in 40% of the rows stays beside, so none of it is cut off.
  const long = Array.from({ length: 12 }, () => ({ label: "seen", text: "word ".repeat(60), tone: "text", wrap: true }))
  assert.equal(viewerLayout({ width: 117, height: 46, size: wide, details: long }).beside, true)
  // Narrow, the record always goes below (as before); without a size, beside from 90 columns.
  assert.equal(viewerLayout({ width: 80, height: 30, size: { width: 800, height: 1280 }, details: record }).beside, false)
  assert.deepEqual(viewerLayout({ width: 117, height: 46, details: record }), { beside: true, picture: { columns: 72, rows: 45 }, details: { width: 44, height: 46 } })
  // Zoomed, or without a record, the picture has every column and row but its caption's.
  const zoomed = viewerLayout({ width: 176, height: 47, size: wide, details: record, zoom: true })
  assert.deepEqual(zoomed, { beside: false, picture: { columns: 176, rows: 46 }, details: { width: 176, height: 0 } })
  assert.deepEqual(fitCells(1280, 800, zoomed.picture.columns, zoomed.picture.rows), { columns: 147, rows: 46 })
  assert.deepEqual(viewerLayout({ width: 60, height: 20, size: wide, details: [] }).picture, { columns: 60, rows: 19 })
})

test("256-color quantization picks the nearest of the 6×6×6 cube or the gray ramp, never the theme's first 16", () => {
  assert.equal(nearest256(255, 0, 0), 196)
  assert.equal(nearest256(255, 255, 255), 231)
  assert.equal(nearest256(0, 0, 0), 16)
  assert.equal(nearest256(128, 128, 128), 244)
  assert.equal(nearest256(95, 135, 175), 16 + 1 * 36 + 2 * 6 + 3)
  assert.equal(nearest256(8, 8, 8), 232)
  assert.equal(PALETTE[196], "#ff0000")
  assert.equal(PALETTE[244], "#808080")
  assert.equal(PALETTE[67], "#5f87af")
  assert.equal(Object.keys(PALETTE).length, 240)
  for (let value = 0; value < 256; value += 5) assert.ok(nearest256(value, 255 - value, value >> 1) >= 16)
})

test("24-bit color is used only where COLORTERM says so", () => {
  assert.equal(truecolorTerminal({ COLORTERM: "truecolor" }), true)
  assert.equal(truecolorTerminal({ COLORTERM: "24bit" }), true)
  assert.equal(truecolorTerminal({ TERM: "xterm-256color", TERM_PROGRAM: "Apple_Terminal" }), false)
  assert.equal(truecolorTerminal({}), false)
})

test("a real image protocol is detected only from what the terminal sets, never inside screen or tmux without passthrough", () => {
  assert.deepEqual(imageProtocol({ TERM: "xterm-kitty" }), { protocol: "kitty", tmux: false })
  assert.deepEqual(imageProtocol({ TERM_PROGRAM: "ghostty" }), { protocol: "kitty", tmux: false })
  assert.deepEqual(imageProtocol({ TERM_PROGRAM: "iTerm.app" }), { protocol: "iterm", tmux: false })
  assert.deepEqual(imageProtocol({ LC_TERMINAL: "iTerm2", SSH_CONNECTION: "1 2 3 4" }), { protocol: "iterm", tmux: false })
  assert.deepEqual(imageProtocol({ TERM_PROGRAM: "WezTerm" }), { protocol: "iterm", tmux: false })
  assert.equal(imageProtocol({ TERM: "xterm-256color", TERM_PROGRAM: "Apple_Terminal" }), undefined)
  assert.equal(imageProtocol({ TERM: "screen-256color", TMUX: "/tmp/tmux-1/default,1,0", TERM_PROGRAM: "tmux" }), undefined)
  assert.equal(imageProtocol({ KITTY_WINDOW_ID: "1", TMUX: "/tmp/tmux" }), undefined)
  assert.deepEqual(imageProtocol({ KITTY_WINDOW_ID: "1", TMUX: "/tmp/tmux" }, { passthrough: true }), { protocol: "kitty", tmux: true })
  assert.equal(imageProtocol({ TERM: "xterm-kitty", STY: "1.pts" }), undefined)
  assert.equal(imageProtocol({ TERM: "xterm-kitty", NURELCODE_IMAGES: "blocks" }), undefined)
  assert.equal(imageProtocol({ TERM: "xterm-kitty", NURELCODE_IMAGES: "halfblocks" }), undefined)
  assert.deepEqual([blockMode({}), blockMode({ NURELCODE_IMAGES: "blocks" }), blockMode({ NURELCODE_IMAGES: "halfblocks" })], ["quadrant", "quadrant", "half"])
})

test("image sequences place the picture at its cell, chunk Kitty's data, wrap for tmux and clear again", () => {
  const png = Buffer.alloc(5000, 7)
  const kitty = imageSequence(png, { protocol: "kitty", tmux: false }, { x: 4, y: 2, columns: 30, rows: 10 })
  assert.ok(kitty.startsWith("\x1b7\x1b[3;5H\x1b_Ga=T,f=100,t=d,i=7301,p=1,c=30,r=10,C=1,q=2,m=1;"))
  assert.ok(kitty.endsWith("\x1b\\\x1b8"))
  assert.equal(kitty.split("\x1b_G").length - 1, Math.ceil(png.toString("base64").length / 4096))
  assert.match(kitty, /\x1b_Gm=0;[A-Za-z0-9+/=]+\x1b\\\x1b8$/)
  const iterm = imageSequence(png, { protocol: "iterm", tmux: false }, { x: 0, y: 0, columns: 20, rows: 8 })
  assert.ok(iterm.startsWith(`\x1b7\x1b[1;1H\x1b]1337;File=inline=1;size=5000;width=20;height=8;preserveAspectRatio=1:${png.toString("base64")}\x07`))
  const wrapped = imageSequence(Buffer.from("x"), { protocol: "iterm", tmux: true }, { x: 0, y: 0, columns: 1, rows: 1 })
  assert.ok(wrapped.includes("\x1bPtmux;\x1b\x1b]1337;"), "every ESC inside the passthrough is doubled")
  assert.equal(clearImageSequence({ protocol: "kitty", tmux: false }, { x: 0, y: 0, columns: 1, rows: 1 }), "\x1b_Ga=d,d=I,i=7301,q=2\x1b\\")
  assert.equal(clearImageSequence({ protocol: "iterm", tmux: false }, { x: 2, y: 1, columns: 3, rows: 2 }), "\x1b7\x1b[2;3H\x1b[3X\x1b[3;3H\x1b[3X\x1b8")
})

test("image files are known by name and their size read from the first bytes of each format", () => {
  assert.ok(isImagePath("a/b/Shot.PNG") && isImagePath("x.webp") && !isImagePath("logo.svg") && !isImagePath("notes.txt"))
  assert.match(".nurel/screenshots/view-1700000000000-0123abcd-2.png", SHOT_PATH)
  assert.doesNotMatch("src/view-1-0123abcd.png", SHOT_PATH)
  const pngHead = Buffer.alloc(24)
  pngHead.writeUInt32BE(0x89504e47, 0)
  pngHead.writeUInt32BE(640, 16)
  pngHead.writeUInt32BE(480, 20)
  assert.deepEqual(imageInfo(pngHead), { format: "PNG", width: 640, height: 480 })
  const gif = Buffer.from("GIF89a\x20\x03\x58\x02", "latin1")
  assert.deepEqual(imageInfo(gif), { format: "GIF", width: 800, height: 600 })
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03])
  assert.deepEqual(imageInfo(jpeg), { format: "JPEG", width: 640, height: 480 })
  const webp = Buffer.alloc(30)
  webp.write("RIFF", 0, "latin1")
  webp.write("WEBPVP8X", 8, "latin1")
  webp.writeUIntLE(1919, 24, 3)
  webp.writeUIntLE(1079, 27, 3)
  assert.deepEqual(imageInfo(webp), { format: "WebP", width: 1920, height: 1080 })
  const bmp = Buffer.alloc(26)
  bmp.write("BM", 0, "latin1")
  bmp.writeInt32LE(32, 18)
  bmp.writeInt32LE(-16, 22)
  assert.deepEqual(imageInfo(bmp), { format: "BMP", width: 32, height: 16 })
  assert.equal(imageInfo(Buffer.from("plain text")), undefined)
})

test("a review's findings name files to open, with their lines, each once", () => {
  const findings = "The login button is clipped (src/ui/Login.tsx:42). Also see src/ui/Login.tsx:42 and styles/app.css; version 1.2.3 and example.com are not files. README.md:7 needs the new flag; ./lib/x.js too."
  assert.deepEqual(findingRefs(findings), [{ path: "src/ui/Login.tsx", line: 42 }, { path: "styles/app.css", line: undefined }, { path: "README.md", line: 7 }, { path: "lib/x.js", line: undefined }])
  assert.deepEqual(findingRefs(undefined), [])
  assert.equal(findingRefs(Array.from({ length: 12 }, (_, index) => `f${index}.js:1`).join(" ")).length, 9)
})

test("a shot's details list what was seen and reported first, then the page, who took it and the files its review names", () => {
  const now = Date.UTC(2026, 9, 21, 12, 0, 0)
  const shot = { id: "view-1-0123abcd", at: now - 90000, agent: "nurel", source: "agent", recorded: true, task: { id: "task-1", title: "Login page", state: "reviewing" },
    review: { id: "review-1", round: 2, reviewer: "code-review", active: true }, description: "The form renders; the button is cut off.", question: "Is the button visible?",
    consoleErrors: ["TypeError: x is undefined"], pageErrors: [], failedRequests: ["http://localhost:5174/api: HTTP 500"], consoleWarnings: [], url: "http://localhost:5174/", title: "App",
    viewport: { width: 1280, height: 800 }, frames: [{ name: "a" }, { name: "b" }] }
  const lines = shotDetails(shot, { findings: "Fix src/Login.tsx:12", now })
  assert.deepEqual(lines.map((line) => line.label), ["task", "review", "seen", "asked", "console", "request", "page", "viewport", "taken", "files"])
  assert.equal(lines.find((line) => line.label === "review").text, "round 2 · code-review · under review")
  assert.equal(lines.find((line) => line.label === "viewport").text, "1280×800 · 2 frames")
  assert.equal(lines.find((line) => line.label === "taken").text, "1 min ago by nurel")
  assert.deepEqual(lines.at(-1), { label: "files", text: "1 src/Login.tsx:12", tone: "accent", ref: { path: "src/Login.tsx", line: 12 } })
  assert.deepEqual(shotDetails({ ...shot, consoleErrors: [], failedRequests: [] }, { now }).find((line) => line.label === "errors"), { label: "errors", text: "none reported", tone: "success" })
  assert.equal(shotDetails({ id: "view-1-0123abcd", at: now, recorded: false, frames: [] }, { now }).find((line) => line.label === "seen").tone, "textMuted")
  assert.deepEqual(shotDetails(undefined), [])
  // A reviewer's shot of its candidate: the commit and command that served it, where it was taken,
  // and whether the review's findings cite it.
  const reviewed = { ...shot, id: "view-1760000000000-0123abcd", agent: "code-review", source: "review", candidate: { commit: "0123456789abcdef0123", tree: "f".repeat(40) },
    serve: { command: "npm run dev -- --port $PORT", source: ".nurel/testing.json", port: 51234 }, restored: [".cache/"] }
  const cited = shotDetails(reviewed, { findings: "The button is clipped (screens: view-1760000000000-0123abcd) in src/Login.tsx:12", now })
  assert.deepEqual(cited.filter((line) => ["commit", "cited", "restored", "taken"].includes(line.label)).map((line) => [line.label, line.text]), [
    ["commit", "0123456789 · served by npm run dev -- --port $PORT"], ["cited", "in the review's findings"],
    ["restored", "the server wrote 1 path in the review checkout, put back: .cache/"], ["taken", "1 min ago by code-review in its review checkout"]])
  assert.deepEqual(cited.filter((line) => line.ref).map((line) => line.ref.path), ["src/Login.tsx"], "a cited shot id is not a file")
  assert.equal(shotDetails(reviewed, { findings: "No defects.", now }).some((line) => line.label === "cited"), false, "uncited without its id in the findings")
  assert.deepEqual(citedShots("Clipped button (screens: view-1760000000000-0123abcd). See also screens: view-1760000000001-89abcdef, view-1760000000000-0123abcd."),
    ["view-1760000000000-0123abcd", "view-1760000000001-89abcdef"], "each cited shot once, in order")
  assert.deepEqual(citedShots("preview-1-0123abcd, view-1-0123abc and view-1-0123abcdz are not shot ids"), [])
  assert.deepEqual([citedShots(undefined), citedShots("")], [[], []])
  assert.equal(ago(now - 5000, now), "5 s ago")
  assert.equal(ago(now - 7200000, now), "2 h ago")
})

test("the gallery list heads each task and review round, and only shots are rows to select", () => {
  const shot = (id) => ({ id, at: 1, frames: [] })
  const rows = galleryRows([{ key: "task-1", task: { id: "task-1", title: "Login", state: "reviewing" }, count: 2, rounds: [
    { key: "review-2", label: "review 2 · code-review", review: { id: "review-2" }, shots: [shot("a")] }, { key: "none", label: "before review", shots: [shot("b")] }] },
  { key: "other", count: 1, rounds: [{ key: "none", label: "not for a task", shots: [shot("c")] }] }])
  assert.deepEqual(rows.map((row) => `${row.kind}:${row.kind === "shot" ? row.shot.id : row.text}`), ["task:Login", "round:review 2 · code-review", "shot:a", "round:before review", "shot:b", "task:Other screenshots", "shot:c"])
  assert.equal(rows[2].review.id, "review-2")
})
