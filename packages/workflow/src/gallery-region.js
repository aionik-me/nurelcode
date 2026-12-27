// The gallery's source-pixel selection editor. Geometry is shared with its tests and the server;
// its source is embedded in the page, so zoom or a resized canvas never changes saved coordinates.
export function regionGeometry() {
  const clamp = (n, low, high) => Math.min(high, Math.max(low, n))
  return {
    point(x, y, rect, width, height, outside = false) {
      if (!(rect.width > 0 && rect.height > 0 && width > 0 && height > 0)) return
      const scale = Math.min(rect.width / width, rect.height / height)
      const px = (x - rect.left - (rect.width - width * scale) / 2) / scale
      const py = (y - rect.top - (rect.height - height * scale) / 2) / scale
      if (!outside && (px < 0 || py < 0 || px > width || py > height)) return
      return { x: clamp(px, 0, width), y: clamp(py, 0, height) }
    },
    box(a, b, width, height) {
      const x = clamp(Math.floor(Math.min(a.x, b.x)), 0, width - 1)
      const y = clamp(Math.floor(Math.min(a.y, b.y)), 0, height - 1)
      return { x, y, width: clamp(Math.ceil(Math.max(a.x, b.x)), x + 1, width) - x,
        height: clamp(Math.ceil(Math.max(a.y, b.y)), y + 1, height) - y }
    },
    valid(box, width, height) {
      return Boolean(box && [box.x, box.y, box.width, box.height].every(Number.isSafeInteger)
        && box.x >= 0 && box.y >= 0 && box.width > 0 && box.height > 0 && box.x + box.width <= width && box.y + box.height <= height)
    },
  }
}

export const REGION_HTML = `<dialog id="region-editor" class="region-editor" aria-labelledby="region-title" hidden>
<div class="region-top"><b id="region-title">Select an area</b><span id="region-size" class="muted"></span><span class="grow"></span><button id="region-close" class="small" type="button" aria-label="Close selection editor">✕</button></div>
<div class="region-layout"><div id="region-stage" class="region-stage"><div id="region-paper"><canvas id="region-canvas" tabindex="0" aria-label="Draw an area on the original image"></canvas></div></div>
<aside class="region-tools"><div class="region-row" role="group" aria-label="Selection type"><button id="region-box" class="small" type="button" aria-pressed="true">Box</button><button id="region-mask" class="small" type="button" aria-pressed="false">Paint mask</button></div>
<p id="region-help" class="muted">Drag to draw a box. Coordinates use the original image's pixels.</p>
<div id="region-coordinates" class="region-fields">${["x", "y", "width", "height"].map((key) => `<label>${key}<input id="region-${key}" type="number" min="${key === "x" || key === "y" ? 0 : 1}" step="1"></label>`).join("")}</div>
<div id="region-brush-tools" hidden><label>Brush <input id="region-brush" type="range" min="1" max="256" value="32"> <span id="region-brush-size">32 px</span></label><label><input id="region-erase" type="checkbox"> Eraser</label><p class="muted">White marks the area to edit; black preserves it. Masks save locally. The gateway currently edits boxes only.</p></div>
<div class="region-row"><button id="region-undo" class="small" type="button">Undo</button><button id="region-clear" class="small" type="button">Clear</button><label>Zoom <input id="region-zoom" type="range" min="1" max="8" step="0.25" value="1"></label></div>
<label>What should change?<textarea id="region-prompt" placeholder="Describe the change inside the selected area"></textarea></label>
<label>Output (optional)<input id="region-output" type="text" placeholder="assets/updated.png" spellcheck="false"></label>
<div class="region-row"><button id="region-save" class="small" type="button" disabled>Save selection</button><button id="region-send" class="small" type="button" disabled>Send to agent</button></div>
<p class="muted">Saved selections older than 30 days may be cleared on later saves. Copy their files elsewhere to keep them.</p>
<p id="region-status" role="status" aria-live="polite"></p><div id="region-result" hidden><button id="region-copy" class="small" type="button">Copy image request</button><textarea id="region-request" readonly aria-label="Saved image request"></textarea></div>
</aside></div></dialog>`

export const REGION_STYLE = `.region-editor{position:fixed;inset:12px;width:auto;height:auto;max-width:none;max-height:none;margin:0;padding:0;color:var(--text);background:var(--bg);border:var(--frame) var(--border);border-radius:var(--radius)}
.region-editor[open]{display:flex;flex-direction:column}.region-editor [hidden]{display:none!important}.region-editor::backdrop{background:var(--bg);opacity:.8}.region-top{display:flex;align-items:center;gap:10px;padding:10px;border-bottom:var(--frame) var(--border)}
.region-layout{display:grid;grid-template-columns:minmax(0,1fr) 310px;flex:1;min-height:0}.region-stage{overflow:auto;min-height:0;min-width:0;background:var(--element);padding:8px;box-sizing:border-box}.region-stage canvas{display:block;margin:auto;touch-action:none;cursor:crosshair;color:var(--primary);outline-offset:2px}
.region-tools{overflow:auto;padding:12px;display:flex;flex-direction:column;gap:10px;border-left:var(--frame) var(--border);background:var(--panel)}.region-tools p{margin:0;font-size:12px;line-height:1.5}.region-tools label{display:flex;flex-direction:column;gap:4px;font-size:12px}.region-tools input,.region-tools textarea{box-sizing:border-box;max-width:100%;font:inherit;color:var(--text);background:var(--element);border:var(--frame) var(--border);border-radius:var(--radius);padding:6px}.region-tools textarea{min-height:64px;resize:vertical}.region-tools input[type=range]{width:100%;padding:0}.region-tools button[aria-pressed=true]{background:var(--primary);color:var(--bg)}
.region-fields{display:grid;grid-template-columns:1fr 1fr;gap:6px}.region-fields input{width:100%}.region-row{display:flex;gap:6px;flex-wrap:wrap;align-items:center}.region-row label{flex:1;min-width:90px}#region-status{min-height:1.5em;overflow-wrap:anywhere}#region-request{width:100%;font:11px/1.5 var(--mono);min-height:100px}.region-editor .grow{flex:1}
@media(max-width:700px){.region-editor{inset:4px}.region-layout{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(180px,1fr) minmax(0,42vh)}.region-tools{border-left:0;border-top:var(--frame) var(--border)}}`

export const REGION_SCRIPT = String.raw`
const regionMath = (${regionGeometry.toString()})()
const regionDialog = $("region-editor")
const regionCanvas = $("region-canvas")
const regionContext = regionCanvas.getContext("2d")
const R = { epoch: 0, source: null, image: null, box: null, mode: "box", strokes: [], points: 0, painted: false, pointer: null, from: null, active: null, busy: false, frame: 0, opener: null, mask: null, tint: null }
const regionHasPaint = () => {
  const pixels = R.tint.getContext("2d").getImageData(0, 0, R.tint.width, R.tint.height).data
  for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) return true
  return false
}
const regionRelease = () => {
  if (R.active) R.painted = regionHasPaint()
  R.active = null
  const pointer = R.pointer
  R.pointer = null
  if (pointer !== null && regionCanvas.hasPointerCapture(pointer)) regionCanvas.releasePointerCapture(pointer)
}
const regionSay = (text) => { $("region-status").textContent = text }
const regionReady = () => Boolean(R.image && !R.busy && R.pointer === null && (R.mode === "box" ? regionMath.valid(R.box, R.image.width, R.image.height) : R.painted))
const regionButtons = () => {
  $("region-save").disabled = !regionReady()
  $("region-send").disabled = !regionReady() || R.mode === "mask"
  $("region-send").title = R.mode === "mask" ? "The gateway currently edits boxes only; save this mask locally" : "Save the box and ask the agent to edit it"
}
const regionFields = () => ["x", "y", "width", "height"].forEach((key) => { $("region-" + key).value = R.box ? R.box[key] : "" })
const regionDraw = () => {
  R.frame = 0
  if (!R.image || regionDialog.hidden) return
  const w = R.image.width, h = R.image.height
  regionContext.clearRect(0, 0, w, h)
  regionContext.drawImage(R.image, 0, 0)
  regionContext.strokeStyle = regionContext.fillStyle = getComputedStyle(regionCanvas).color
  if (R.mode === "box" && R.box) {
    regionContext.globalAlpha = .2
    regionContext.fillRect(R.box.x, R.box.y, R.box.width, R.box.height)
    regionContext.globalAlpha = 1
    regionContext.lineWidth = 2 * w / Math.max(1, regionCanvas.getBoundingClientRect().width)
    regionContext.strokeRect(R.box.x, R.box.y, R.box.width, R.box.height)
  }
  if (R.mode === "mask") { regionContext.globalAlpha = .45; regionContext.drawImage(R.tint, 0, 0); regionContext.globalAlpha = 1 }
  regionButtons()
}
const regionRender = () => { if (!R.frame) R.frame = requestAnimationFrame(regionDraw) }
const regionStroke = (stroke, from, to) => {
  const draw = (canvas, color, erase) => {
    const ctx = canvas.getContext("2d")
    ctx.globalCompositeOperation = erase ? "destination-out" : "source-over"
    ctx.lineWidth = stroke.size
    ctx.lineCap = ctx.lineJoin = "round"
    ctx.strokeStyle = ctx.fillStyle = color
    if (from.x === to.x && from.y === to.y) { ctx.beginPath(); ctx.arc(from.x, from.y, stroke.size / 2, 0, Math.PI * 2); ctx.fill() }
    else { ctx.beginPath(); ctx.moveTo(from.x, from.y); ctx.lineTo(to.x, to.y); ctx.stroke() }
  }
  draw(R.mask, stroke.erase ? "black" : "white", false)
  draw(R.tint, getComputedStyle(regionCanvas).color, stroke.erase)
}
const regionReplay = () => {
  const ctx = R.mask.getContext("2d")
  ctx.globalCompositeOperation = "source-over"; ctx.fillStyle = "black"; ctx.fillRect(0, 0, R.mask.width, R.mask.height)
  R.tint.getContext("2d").clearRect(0, 0, R.tint.width, R.tint.height)
  R.strokes.forEach((stroke) => stroke.points.forEach((point, i) => regionStroke(stroke, stroke.points[Math.max(0, i - 1)], point)))
  R.painted = regionHasPaint()
  regionRender()
}
const regionLayout = () => {
  if (!R.image) return
  const stage = $("region-stage"), zoom = Number($("region-zoom").value)
  const scale = Math.min(Math.max(1, stage.clientWidth - 16) / R.image.width, Math.max(1, stage.clientHeight - 16) / R.image.height, 1) * zoom
  const w = Math.max(1, R.image.width * scale), h = Math.max(1, R.image.height * scale)
  regionCanvas.style.width = w + "px"; regionCanvas.style.height = h + "px"
  $("region-paper").style.width = Math.max(w, stage.clientWidth - 16) + "px"
  $("region-paper").style.minHeight = Math.max(h, stage.clientHeight - 16) + "px"
  regionRender()
}
const closeRegion = () => {
  R.epoch++; regionRelease()
  if (R.frame) cancelAnimationFrame(R.frame)
  R.frame = 0
  regionDialog.close(); regionDialog.hidden = true
  if (R.mask) R.mask.width = R.mask.height = R.tint.width = R.tint.height = 1
  R.source = R.image = R.mask = R.tint = null
  regionCanvas.width = regionCanvas.height = 1
  R.opener && R.opener.isConnected && R.opener.focus()
}
const openRegion = (source) => {
  const epoch = ++R.epoch
  R.source = source; R.image = null; R.box = null; R.strokes = []; R.points = 0; R.painted = false; R.busy = false; R.pointer = null; R.active = null; R.opener = document.activeElement
  $("region-zoom").value = "1"; $("region-prompt").value = ""; $("region-output").value = ""; $("region-result").hidden = true
  $("region-size").textContent = ""
  regionFields(); regionButtons(); regionSay("Loading the original image…")
  regionDialog.hidden = false; regionDialog.showModal()
  const ready = (image) => {
    if (epoch !== R.epoch || regionDialog.hidden) return
    const width = image.naturalWidth || image.width, height = image.naturalHeight || image.height
    if (!width || !height) return regionSay("The image frame is not ready. Close the editor and try again when it has loaded.")
    if (width > 8192 || height > 8192 || width * height > 16777216) return regionSay("This image is too large for the selection editor (16 million pixels maximum).")
    R.image = image
    regionCanvas.width = width; regionCanvas.height = height
    R.mask = document.createElement("canvas"); R.tint = document.createElement("canvas")
    R.mask.width = R.tint.width = width; R.mask.height = R.tint.height = height
    $("region-size").textContent = width + " × " + height + " px"
    regionReplay(); regionLayout(); regionSay(""); regionCanvas.focus()
  }
  if (source.image) return ready(source.image)
  const image = new Image()
  image.onload = () => ready(image)
  image.onerror = () => { if (epoch === R.epoch) regionSay("The original image could not load. Close the editor and refresh the gallery.") }
  image.src = source.src
}
const regionMode = (mode) => {
  regionRelease()
  R.mode = mode
  $("region-box").setAttribute("aria-pressed", String(mode === "box")); $("region-mask").setAttribute("aria-pressed", String(mode === "mask"))
  $("region-coordinates").hidden = mode !== "box"; $("region-brush-tools").hidden = mode !== "mask"
  $("region-help").textContent = mode === "box" ? "Drag to draw a box. Coordinates use the original image's pixels." : "Paint over the area to change; use Eraser to remove parts. Brush size is in original pixels."
  regionRender(); regionButtons()
}
$("region-box").onclick = () => regionMode("box")
$("region-mask").onclick = () => regionMode("mask")
$("region-close").onclick = closeRegion
regionDialog.addEventListener("cancel", (event) => { event.preventDefault(); closeRegion() })
$("region-zoom").oninput = regionLayout
$("region-brush").oninput = () => { $("region-brush-size").textContent = $("region-brush").value + " px" }
$("region-clear").onclick = () => { regionRelease(); R.box = null; R.strokes = []; R.points = 0; regionFields(); if (R.mask) regionReplay(); regionRender() }
$("region-undo").onclick = () => { regionRelease(); if (R.mode === "box") { R.box = null; regionFields() } else { const stroke = R.strokes.pop(); R.points -= stroke ? stroke.points.length : 0; if (R.mask) regionReplay() } regionRender() }
;["x", "y", "width", "height"].forEach((key) => { $("region-" + key).onchange = () => {
  const box = Object.fromEntries(["x", "y", "width", "height"].map((name) => [name, Number($("region-" + name).value)]))
  if (!R.image || ["x", "y", "width", "height"].some((name) => !$("region-" + name).value) || !regionMath.valid(box, R.image.width, R.image.height)) { R.box = null; regionRender(); regionButtons(); return regionSay("The box must stay inside the original image, with positive width and height.") }
  R.box = box; regionSay(""); regionRender()
} })
const regionPoint = (event, outside) => regionMath.point(event.clientX, event.clientY, regionCanvas.getBoundingClientRect(), R.image.width, R.image.height, outside)
regionCanvas.addEventListener("pointerdown", (event) => {
  if (!R.image || R.busy || event.button !== 0 || R.pointer !== null) return
  const point = regionPoint(event, false)
  if (!point) return
  if (R.mode === "mask" && (R.strokes.length >= 2000 || R.points >= 50000)) return regionSay("Save this mask before adding more strokes.")
  regionSay("")
  event.preventDefault(); regionCanvas.focus(); regionCanvas.setPointerCapture(event.pointerId); R.pointer = event.pointerId; R.from = point
  if (R.mode === "box") { R.box = regionMath.box(point, point, R.image.width, R.image.height); regionFields() }
  if (R.mode === "mask") {
    R.active = { size: Number($("region-brush").value), erase: $("region-erase").checked, points: [point] }
    R.strokes.push(R.active); R.points++; regionStroke(R.active, point, point)
  }
  regionRender()
})
regionCanvas.addEventListener("pointermove", (event) => {
  if (!R.image || event.pointerId !== R.pointer) return
  const point = regionPoint(event, true)
  if (R.mode === "box") { R.box = regionMath.box(R.from, point, R.image.width, R.image.height); regionFields() }
  if (R.mode === "mask" && R.active) {
    if (R.active.points.length >= 5000 || R.points >= 50000) {
      regionSay(R.points >= 50000 ? "Save this mask before adding more strokes." : "This stroke is full. Lift and start a new stroke to keep painting.")
      regionRelease(); regionButtons(); return
    }
    regionStroke(R.active, R.active.points.at(-1), point); R.active.points.push(point); R.points++
  }
  regionRender()
})
const regionEnd = (event) => { if (event.pointerId === R.pointer) { regionRelease(); regionButtons() } }
regionCanvas.addEventListener("pointerup", regionEnd); regionCanvas.addEventListener("pointercancel", regionEnd); regionCanvas.addEventListener("lostpointercapture", regionEnd)
const saveRegion = async (tell) => {
  if (!regionReady()) return
  if (tell && R.mode === "mask") return regionSay("Save the mask locally; the gateway currently edits boxes only.")
  const text = $("region-prompt").value.trim()
  if (tell && !text) { regionSay("Describe what should change before sending it to the agent."); $("region-prompt").focus(); return }
  const epoch = R.epoch
  const body = { kind: "region", id: R.source.id, frame: R.source.frame, ...(R.source.png ? { png: R.source.png, at: R.source.at } : {}), text, output: $("region-output").value.trim(), tell,
    ...(R.mode === "box" ? { box: R.box } : { mask: R.mask.toDataURL("image/png").split(",")[1] }) }
  R.busy = true; regionButtons(); regionSay(tell ? "Saving and sending…" : "Saving selection…")
  try {
    const response = await fetch(at("/action"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    const result = await response.json()
    if (epoch !== R.epoch) return
    if (!response.ok || !result.ok) throw new Error(result.message || "The selection could not be saved")
    regionSay(result.message); $("region-request").value = JSON.stringify(result.studio || result.call || result.selection, null, 2)
    $("region-copy").textContent = result.studio ? "Copy Studio box" : result.exportOnly ? "Copy saved selection" : "Copy image request"; $("region-result").hidden = false
  } catch (error) { if (epoch === R.epoch) regionSay(error.message) }
  finally { if (epoch === R.epoch) { R.busy = false; regionButtons() } }
}
$("region-save").onclick = () => saveRegion(false)
$("region-send").onclick = () => saveRegion(true)
$("region-copy").onclick = async () => {
  try { await navigator.clipboard.writeText($("region-request").value); regionSay("Saved selection copied") }
  catch { $("region-request").focus(); $("region-request").select(); regionSay("Select and copy the saved selection below") }
}
new ResizeObserver(() => { if (!regionDialog.hidden) regionLayout() }).observe($("region-stage"))
document.addEventListener("keydown", (event) => {
  if (regionDialog.hidden) return
  event.stopImmediatePropagation()
  if (event.key === "Escape") { event.preventDefault(); closeRegion(); return }
  if (event.target instanceof Element && event.target.closest("input, textarea, select")) return
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") { event.preventDefault(); $("region-undo").click() }
}, { capture: true })
`
