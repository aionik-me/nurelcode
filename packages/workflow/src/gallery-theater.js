// The gallery's video theater (src/gallery-page.js puts it on the page): a video wide, played or
// stepped frame by frame, slowed, looped between marks, beside its review keyed to time (its frame
// sheet, the motion and sound measured stretch by stretch, its cuts, what it was made as); and the
// actions the user takes from there (src/gallery-actions.js): save the frame on screen, trim to the
// marks, put the take in the project, or tell the agent that made it something, ask it to redo it
// or to make a variation. It opens from a video card's Theater button or #theater/<shot>.

export const THEATER_HTML = `<div id="theater" class="theater" hidden role="dialog" aria-modal="true" aria-label="Video theater">
<div class="tmain">
<div class="tstage">
<div class="tview"><video id="tvideo" playsinline preload="auto"></video><span id="tprimary" hidden></span></div>
<div id="tsecondary" class="tview" hidden><video id="tother" hidden muted playsinline preload="auto" aria-label="Comparison clip"></video><img id="tpainted" hidden alt="Painted start frame"><span id="tpair"></span></div>
</div>
<div class="tscrub"><div id="tmarks" class="tmarks" aria-hidden="true"></div><input id="tpos" type="range" min="0" max="10000" value="0" step="1" aria-label="Position"></div>
<div class="tbar">
<button id="tplay" class="small" type="button" title="Play or pause (Space)">▶</button>
<button id="tfback" class="small" type="button" title="Back one frame (←)">‹ frame</button><button id="tffwd" class="small" type="button" title="On one frame (→)">frame ›</button>
<button id="tsback" class="small" type="button" title="Back one second (Shift ←)">−1 s</button><button id="tsfwd" class="small" type="button" title="On one second (Shift →)">+1 s</button>
<select id="tspeed" aria-label="Speed" title="Speed ([ and ])"><option value="0.1">0.1×</option><option value="0.25">0.25×</option><option value="0.5">0.5×</option><option value="1" selected>1×</option><option value="2">2×</option></select>
<button id="tin" class="small" type="button" title="Mark in (I)">In</button><button id="tout" class="small" type="button" title="Mark out (O)">Out</button><button id="tloop" class="small" type="button" aria-pressed="false" title="Loop between the marks (L)">Loop</button>
<form id="tjump"><input id="twhere" type="text" maxlength="16" placeholder="0:12 or #24" aria-label="Go to seconds, minutes and seconds, or frame number prefixed with #" autocomplete="off"><button class="small" type="submit">Go</button></form>
<span id="ttime" class="ttime mono"></span><span class="grow"></span>
<button id="tfull" class="small" type="button" title="Full screen (F)">⤢</button><button id="tclose" class="small" type="button" aria-label="Close (Esc)">✕</button>
</div>
<div class="tacts">
<button id="tapprove" class="small" type="button" hidden></button>
<select id="tcompare" aria-label="Compare at the same time" hidden></select>
<button class="small" type="button" data-act="save-frame" title="Save this frame as a picture in the project (S)">Save frame</button>
<button class="small" type="button" data-act="trim" title="Save In to Out as a clip in the project">Trim to clip</button>
<button class="small" type="button" data-act="use-take" title="Put this take in the project">Use this take</button>
<span class="sep"></span>
<button class="small" type="button" data-act="tell" title="Tell the agent that made it something, at this moment (T)">Tell the agent</button>
<button class="small" type="button" data-act="redo" title="Ask the agent to make it again">Redo</button>
<button class="small" type="button" data-act="variation" title="Ask the agent for a variation of it">Variation</button>
<span id="tfilm" class="tfilm" hidden><span class="sep"></span><button id="tprev" class="small" type="button" title="The shot's previous take (Page Up)">‹ take</button><span id="ttake" class="ttime mono"></span><button id="tnext" class="small" type="button" title="The shot's next take (Page Down)">take ›</button><button id="tchoose" class="small" type="button" title="Choose this take for its shot">Choose</button></span>
</div>
<button id="tregion" class="small" type="button">Select area in this frame</button>
<form id="tform" class="tform" hidden></form>
<p id="tmsg" class="tmsg" role="status"></p>
</div>
<aside class="tside">
<div class="ttabs" role="tablist"><button class="small" type="button" data-tab="review" aria-pressed="true">Review</button><button class="small" type="button" data-tab="motion" aria-pressed="false">Motion</button><button class="small" type="button" data-tab="sound" aria-pressed="false">Sound</button><button class="small" type="button" data-tab="continuity" aria-pressed="false">Continuity</button><button class="small" type="button" data-tab="take" aria-pressed="false">Take</button></div>
<div id="tpanel" class="tpanel"></div>
<p class="keys muted">G go to time or #frame · Space play · ← → frame · Shift ← → second · [ ] speed · I O marks · L loop · S save frame · T tell · F full screen · PgUp PgDn take · Esc close</p>
</aside></div>`

export const THEATER_STYLE = `.theater{position:fixed;inset:0;z-index:40;display:grid;grid-template-columns:minmax(0,1fr) 380px;background:var(--bg)}
.tmain{display:flex;flex-direction:column;min-width:0;min-height:0;padding:10px;gap:8px}
.tstage{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;background:var(--bg);border:var(--frame) var(--border);border-radius:var(--radius);overflow:hidden}
.tstage [hidden]{display:none}#tapprove:not([disabled]){border-color:var(--accent);color:var(--accent)}
.tview{display:flex;flex-direction:column;flex:1;min-width:0;min-height:0;align-self:stretch}
.tview span{padding:8px 12px;background:var(--panel);color:var(--text);font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tview+.tview{border-left:2px solid var(--border)}
@media (max-width:1000px){.tstage{flex-direction:column}.tview+.tview{border-left:none;border-top:2px solid var(--border)}}
.tstage video,.tstage img{flex:1;min-width:0;min-height:0;max-width:100%;max-height:100%;width:100%;height:100%;object-fit:contain;background:var(--bg)}
#tjump{display:flex;gap:4px}#twhere{width:8em;min-width:0}.tscrub{position:relative;height:28px}.tscrub input{position:absolute;inset:0;width:100%;margin:0;background:transparent}
.tmarks{position:absolute;inset:10px 8px;border-radius:4px;background:var(--element);pointer-events:none}
.tmarks .cutmark{position:absolute;top:-4px;bottom:-4px;width:2px;background:var(--warning)}.tmarks .span{position:absolute;top:0;bottom:0;background:var(--accent);opacity:.35}
.tfilm{display:contents}.tfilm[hidden]{display:none}.tbar,.tacts{display:flex;flex-wrap:wrap;align-items:center;gap:6px}.tacts .sep{width:12px}
.ttime{color:var(--muted);font-size:12px;padding-left:6px}.tbar .grow{flex:1}
.tform{display:grid;gap:6px;padding:8px;border:var(--frame) var(--border);border-radius:var(--radius);background:var(--panel)}
.tform label{display:flex;gap:6px;align-items:center;font-size:13px}.tform input[type=text],.tform textarea{width:100%;box-sizing:border-box;font:inherit;color:var(--text);background:var(--element);border:var(--frame) var(--border);border-radius:var(--radius);padding:6px}
.tform textarea{min-height:70px;resize:vertical}.tform .row{display:flex;gap:6px;justify-content:flex-end}
.tmsg{margin:0;min-height:1.2em;font-size:13px;color:var(--muted)}.tmsg.ok{color:var(--success)}.tmsg.bad{color:var(--error)}
.tside{display:flex;flex-direction:column;min-height:0;border-left:var(--frame) var(--border);background:var(--panel)}
.ttabs{display:flex;gap:4px;padding:8px;border-bottom:var(--frame) var(--border)}
.tpanel{flex:1;overflow:auto;padding:10px;font-size:13px}.tpanel img{width:100%;border-radius:4px;cursor:crosshair;display:block;margin:6px 0}
.tpanel .line{display:block;width:100%;text-align:left;font:12px/1.45 var(--mono);color:var(--text);background:none;border:0;border-radius:4px;padding:2px 4px;cursor:pointer;white-space:pre-wrap}
.tpanel .line:hover,.tpanel .line.now{background:var(--element)}.tpanel .line.bad{color:var(--error)}
.tpanel .prose{white-space:pre-wrap;overflow-wrap:anywhere}.tpanel .finding{border-bottom:var(--frame) var(--border);padding:4px 0}.tpanel .finding .fact{display:flex;gap:6px;padding:2px 4px}.tpanel dl{display:grid;grid-template-columns:auto 1fr;gap:4px 10px;margin:0}.tpanel dt{color:var(--muted)}.tpanel dd{margin:0;overflow-wrap:anywhere}
.lead.clip{position:relative}.lead.clip img{position:absolute;inset:0;pointer-events:none}.lead.clip.played img{display:none}.lead.clip .topen{position:absolute;top:6px;right:6px;z-index:2;opacity:.85}.lead.clip .clen{position:absolute;top:6px;left:6px;z-index:2;padding:1px 6px;font-size:12px;background:var(--panel);color:var(--text);border:var(--frame) var(--border);border-radius:var(--radius);opacity:.9;pointer-events:none}.lead.clip .cplay{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:2;width:56px;height:56px;border-radius:50%;font-size:22px;background:var(--panel);color:var(--text);border:var(--frame) var(--border);opacity:.9;cursor:pointer}.lead.clip.played .clen,.lead.clip.played .cplay{display:none}
.wide .cards .shot[data-kind="video"]{grid-column:1/-1}
@media (max-width:900px){.theater{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr) 40vh}.tside{border-left:0;border-top:var(--frame) var(--border)}}`

// The theater's script, after the page's own ($, at). Plain JavaScript with no template literals.
export const THEATER_SCRIPT = String.raw`const theater = $("theater")
const tv = $("tvideo")
const T = { info: null, lines: [], fps: 24, inAt: null, outAt: null, loop: false, tab: "review", act: null, raf: 0, start: null }
const tclock = (t) => { const m = Math.floor(t / 60); const s = t - m * 60; return (m ? m + ":" + (s < 10 ? "0" : "") : "") + s.toFixed(3) + " s" }
const duration = () => Number.isFinite(tv.duration) ? tv.duration : 0
// The picture's own length: a file's duration can run on with its sound by a few frames.
const pictureLength = () => Number(T.info && T.info.seconds) > 0 ? Math.min(Number(T.info.seconds), duration() || Infinity) : duration()
const frameOf = (t) => Math.floor(t * T.fps + 1e-6) + 1
const tsay = (text, tone) => { $("tmsg").textContent = text || ""; $("tmsg").className = "tmsg" + (tone ? " " + tone : "") }
const escapeText = (text) => String(text == null ? "" : text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c])
// Times a review line starts at ("12.0-12.5 s: …", "cut 2 at 13.42 s …").
const lineTime = (line) => { const m = /^(\d+(?:\.\d+)?)-\d+(?:\.\d+)? s/.exec(line) || /\bat (\d+(?:\.\d+)?) s\b/.exec(line); return m ? Number(m[1]) : null }
const cutTimes = () => (T.info.cuts || []).map(lineTime).filter((t) => t !== null)
const showTime = () => {
  const t = tv.currentTime
  $("ttime").textContent = tclock(t) + " · frame " + frameOf(t) + (pictureLength() ? " of " + frameOf(pictureLength() - 1 / T.fps) : "") + (T.inAt !== null || T.outAt !== null ? " · in " + (T.inAt === null ? "–" : T.inAt.toFixed(2)) + " out " + (T.outAt === null ? "–" : T.outAt.toFixed(2)) : "")
  if (duration() && document.activeElement !== $("tpos")) $("tpos").value = String(Math.round(t / duration() * 10000))
  $("tplay").textContent = tv.paused ? "▶" : "❚❚"
  for (const line of T.lines) {
    const active = t >= line.from && t < line.to
    if (active === line.active) continue
    line.active = active
    line.node.classList.toggle("now", active)
  }
}
const tick = () => {
  if (T.loop && T.inAt !== null && T.outAt !== null && tv.currentTime >= T.outAt) tv.currentTime = T.inAt
  showTime()
  if (!tv.paused) T.raf = requestAnimationFrame(tick)
}
const drawMarks = () => {
  const box = $("tmarks")
  box.textContent = ""
  if (!duration()) return
  cutTimes().forEach((t) => { const mark = document.createElement("i"); mark.className = "cutmark"; mark.style.left = (t / duration() * 100) + "%"; mark.title = "cut at " + t + " s"; box.append(mark) })
  if (T.inAt !== null || T.outAt !== null) {
    const span = document.createElement("i")
    span.className = "span"
    const from = T.inAt === null ? 0 : T.inAt
    const to = T.outAt === null ? duration() : T.outAt
    span.style.left = (from / duration() * 100) + "%"
    span.style.width = (Math.max(0, to - from) / duration() * 100) + "%"
    box.append(span)
  }
}
const seek = (t) => { tv.pause(); tv.currentTime = Math.min(Math.max(0, t), Math.max(0, duration() - 1 / (2 * T.fps))); showTime() }
// A frame step lands in the middle of the frame, so every browser shows that frame and no other.
const stepFrames = (n) => seek((frameOf(tv.currentTime) - 1 + n + 0.5) / T.fps)
const lines = (text, tone) => (text || "").split("\n").map((line) => {
  const t = lineTime(line)
  const span = /^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?) s/.exec(line)
  const bad = tone && /jolt|backwards|wrong|silent/i.test(line)
  return t === null ? '<p class="prose">' + escapeText(line) + "</p>" : '<button class="line' + (bad ? " bad" : "") + '" type="button" data-t="' + t + '" data-to="' + (span ? span[2] : t + 0.5) + '">' + escapeText(line) + "</button>"
}).join("")
// A sheet of time-stamped frames: a click seeks to the frame under it (cells in reading order, four across).
const sheetFor = (info) => info.sheetTimes ? '<img data-sheet="' + info.sheetTimes.length + '" src="' + at("/shot/" + info.frames[0]) + '" alt="The frames on a sheet, in reading order">' : ""
const panels = {
  // The agent's "Your model reads images: read …" note is for agents: the card keeps it behind Show more.
  review: (info) => info.motionPreview ? '<h4>' + escapeText(info.title || "Motion preview") + '</h4><div class="prose">' + escapeText(info.prompt || "") + '</div>' +
    (info.studioStage === "preview" ? info.frames.map((name, index) => '<h4>' + ["Start","Midpoint","End"][index] + '</h4><img src="' + at("/shot/" + name) + '" alt="Pose">').join("") : "") : sheetFor(info) + '<div class="prose">' + escapeText(String(info.description || "").split("\n").filter((line) => !/^\s*your model reads images\b/i.test(line)).join("\n").trim() || "Not described.") + "</div>",
  motion: (info) => (info.cuts && info.cuts.length ? "<h4>Cuts</h4>" + lines(info.cuts.join("\n"), true) : "") + "<h4>How it moves</h4>" + (info.motionTable ? lines(info.motionTable, true) : '<p class="muted">Not measured (NurelCode measures motion with its FFmpeg).</p>'),
  sound: (info) => (info.soundTable ? lines(info.soundTable, true) : '<p class="muted">Not measured.</p>') + (info.soundTable && info.frames.length > 1 ? '<img data-spectrum="1" src="' + at("/shot/" + info.frames[info.frames.length - (info.previs ? 2 : 1)]) + '" alt="Its sound as a spectrogram">' : ""),
  continuity: (info) => {
    const c = info.continuity
    if (!c) return '<p class="muted">The continuity supervisor has not checked this video.</p>'
    if (c.checked === "pending") return '<p class="muted">Checking now…</p>'
    const head = c.checked === "unreviewed" ? '<p class="tmsg bad">Not reviewed: ' + escapeText(c.why || "nothing could look at it") + "</p>" : '<p class="muted">Plan: ' + escapeText(c.plan) + "</p>"
    if (!c.findings.length) return head + (c.checked === "checked" ? '<p class="tmsg ok">No breaks found against the plan.</p>' : "")
    return head + c.findings.map((f) => '<div class="finding"><button class="line' + (f.severity === "major" && f.status === "open" ? " bad" : "") + '" type="button"' + (f.at !== null && f.at !== undefined ? ' data-t="' + f.at + '" data-to="' + (f.at + 0.5) + '"' : "") + ">"
      + escapeText(f.id + " · " + f.severity + " · " + f.kind + (f.at !== null && f.at !== undefined ? " · " + f.at + " s" : "") + " · " + f.status + (f.reason ? " (" + f.reason + ")" : "") + "\n" + f.what) + "</button>"
      + '<span class="fact">' + (f.status === "open" ? '<button class="small" type="button" data-finding="' + f.id + '" data-status="accepted">Accept…</button><button class="small" type="button" data-finding="' + f.id + '" data-status="dismissed">Dismiss</button>'
        : '<button class="small" type="button" data-finding="' + f.id + '" data-status="open">Reopen</button>') + "</span></div>").join("")
  },
  take: (info) => {
    const adapters = (items) => Array.isArray(items) ? items.map((item) => item.name + " " + item.weight).join(", ") || "None" : null
    const rows = [["File", info.file], ["Prompt", info.prompt], ["Sound asked", typeof info.sound === "string" ? info.sound : null], ["Shot", info.plan ? (info.plan.plan ? info.plan.plan + " #" + (info.plan.number || "?") + " · " : "") + "camera: " + info.plan.camera + (info.plan.ends_on ? " · ends on: " + info.plan.ends_on : "") : null],
      ["Rendered", [info.size, info.seconds ? info.seconds + " s" : null, info.fps ? info.fps + " fps" : null, info.preset, info.seed !== undefined ? "seed " + info.seed : null].filter(Boolean).join(" · ")],
      ["Requested engine", info.requested_engine !== info.engine && info.requested_engine],
      ["Engine", info.engine || (info.requested_engine && "Not reported")],
      ["Requested LoRAs", adapters(info.requested_loras ?? (info.loras_confirmed === false ? info.loras : undefined))],
      [info.loras_confirmed === undefined ? "LoRAs" : "Applied LoRAs", info.loras_invalid ? "Invalid report" : info.loras_confirmed === false ? "Not reported" : adapters(info.loras)],
      ["Gateway warnings", info.warnings ? info.warnings.join("\n") : null],
      ["Adjusted", info.adjustments ? info.adjustments.join("\n") : null], ["Goes on from", info.continues], ["Variation of", info.variationOf], ["Trimmed from", info.trimmedFrom], ["Made by", info.madeBy], ["Agent", info.agent]]
    return "<dl>" + rows.filter((row) => row[1]).map((row) => "<dt>" + row[0] + '</dt><dd class="prose">' + escapeText(row[1]) + "</dd>").join("") + "</dl>"
  },
}
const showTab = (tab) => {
  T.tab = tab
  document.querySelectorAll(".ttabs [data-tab]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.tab === tab)))
  $("tpanel").innerHTML = panels[tab](T.info)
  T.lines = Array.from($("tpanel").querySelectorAll(".line[data-t]"), (node) => ({ node, from: Number(node.dataset.t), to: Number(node.dataset.to), active: false }))
  showTime()
}
// The cards' videos let go of the clips they are fetching while the theater plays one, so the
// theater's own fetch is not left waiting behind them for one of the browser's few connections to
// the gallery: each is paused and emptied (its poster stays; it fetches again once played).
const releaseCards = () => document.querySelectorAll(".lead.clip video").forEach((video) => {
  video.pause()
  video.controls = false
  video.parentElement.classList.remove("played")
  if (video.readyState === 0 && video.networkState !== 2) return
  const src = video.getAttribute("src")
  video.removeAttribute("src")
  video.load()
  video.setAttribute("src", src)
})
// T.opening: the newest open's token; an answer to an older open, or one that comes after the theater
// was closed, is let go. T.target: the take a step is fetching, so held keys step on from it.
T.opening = 0
T.target = null
const openTheater = (id) => {
  const token = ++T.opening
  return fetch(at("/info", "&id=" + encodeURIComponent(id)), { cache: "no-store" }).then((answer) => answer.ok ? answer.json() : Promise.reject(new Error("HTTP " + answer.status))).then((info) => {
  if (token !== T.opening) return
  T.target = null
  if (!info.clip) return tsay("The gallery keeps no clip of this video.", "bad")
  // A video playing on its card goes on in the theater from where it was, and plays only there.
  const card = document.getElementById(id) && document.getElementById(id).querySelector(".lead.clip video")
  const from = card && !card.ended && card.currentTime > 0 ? card.currentTime : 0
  const going = Boolean(card && !card.paused && !card.ended)
  releaseCards()
  resetComparison()
  T.info = info
  T.fps = Number(info.fps) > 0 ? Number(info.fps) : 24
  T.inAt = T.outAt = null
  $("twhere").value = ""
  T.start = { at: from, play: going }
  tv.src = at("/clip/" + info.clip)
  tv.playbackRate = Number($("tspeed").value)
  theater.hidden = false
  document.body.style.overflow = "hidden"
  closeForm()
  tsay("")
  showTab(info.motionPreview ? "review" : T.tab)
  showFilm()
  showReview()
  if (location.hash !== "#theater/" + id) history.replaceState(null, "", "#theater/" + id)
}).catch((error) => { if (token !== T.opening) return; T.target = null; tsay("Could not open it: " + error.message, "bad") })
}
// A film shot's take (info.film, src/gallery-model.js takesOf): which of its shot's takes it is, the
// takes before and after it, and Choose while it is not the chosen one.
const showFilm = () => {
  const film = T.info && T.info.film
  $("tfilm").hidden = !film
  if (!film) return
  const place = film.takes.indexOf(T.info.id)
  $("ttake").textContent = "Shot " + film.number + " · take " + (place + 1) + " of " + film.takes.length + (film.selection ? " · " + film.selection : "")
  $("tprev").disabled = place <= 0
  $("tnext").disabled = place < 0 || place >= film.takes.length - 1
  $("tchoose").hidden = film.selection === "chosen"
  $("tchoose").disabled = false
}
const stepTake = (n) => {
  const film = T.info && T.info.film
  const from = T.target && film && film.takes.includes(T.target) ? T.target : T.info && T.info.id
  const next = film ? film.takes[film.takes.indexOf(from) + n] : null
  if (!next) return
  T.target = next
  openTheater(next)
}
$("tprev").addEventListener("click", () => stepTake(-1))
$("tnext").addEventListener("click", () => stepTake(1))
// Choose this take for its shot (the cards' own choose action); the list behind is drawn again.
$("tchoose").addEventListener("click", () => {
  const film = T.info && T.info.film
  if (!film) return
  const id = T.info.id
  $("tchoose").disabled = true
  tsay("Choosing…")
  fetch(at("/action"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "choose", id, plan: film.plan, number: film.number }) })
    .then((answer) => answer.json()).then((done) => {
      tsay(done.message, done.ok ? "ok" : "bad")
      if (!done.ok) { $("tchoose").disabled = false; return undefined }
      if (typeof stale === "function") stale()
      return fetch(at("/info", "&id=" + encodeURIComponent(id)), { cache: "no-store" }).then((answer) => answer.json()).then((info) => { if (T.info && T.info.id === id) { T.info = info; resetComparison(); showFilm(); showReview() } })
    }).catch((error) => { $("tchoose").disabled = false; tsay("Could not choose it: " + error.message, "bad") })
})
const other = $("tother")
const compare = $("tcompare")
const resetComparison = () => {
  other.pause()
  other.hidden = true
  other.removeAttribute("src")
  other.load()
  $("tsecondary").hidden = true
  $("tprimary").hidden = true
}
const syncComparison = (force) => {
  if (other.hidden || !Number.isFinite(other.duration)) return
  const time = Math.min(tv.currentTime, other.duration)
  other.playbackRate = tv.playbackRate
  if (force || Math.abs(time - other.currentTime) > 0.09) other.currentTime = time
  if (tv.paused || tv.seeking || time >= other.duration) other.pause()
  else if (other.paused) other.play().catch(() => {})
}
other.onloadedmetadata = () => syncComparison(true)
for (const event of ["playing","pause","seeking","seeked","ratechange","timeupdate"]) tv.addEventListener(event, () => syncComparison(event === "seeked" || event === "pause"))
const continuitySummary = (info) => {
  const check = info.continuity
  if (!check || check.checked !== "checked") return check?.checked || "unreviewed"
  const open = check.findings.filter((item) => item.status === "open").length
  return open ? open + " open finding" + (open === 1 ? "" : "s") : "no open findings"
}
const pairLabels = (left, right) => {
  $("tprimary").textContent = "A · " + left
  $("tpair").textContent = "B · " + right
  $("tsecondary").hidden = $("tprimary").hidden = false
}
const takeLabel = (info) => {
  if (info.motionPreview) return info.studioStage === "track" ? "Tracked mask" : "Motion guide"
  const name = info.film ? "Take " + (info.film.takes.indexOf(info.id) + 1) : info.title || info.id
  return [name, info.studioStage, continuitySummary(info)].filter(Boolean).join(" · ")
}
compare.onchange = async () => {
  resetComparison()
  const id = compare.value
  const info = T.info
  if (!id || !info) return
  const match = await fetch(at("/info", "&id=" + encodeURIComponent(id)), { cache:"no-store" })
    .then((answer) => answer.ok ? answer.json() : null).catch(() => null)
  if (T.info !== info || compare.value !== id) return
  if (!match?.clip || !match.plan || match.plan.plan !== info.plan?.plan || match.plan.number !== info.plan.number)
    return tsay("That comparison is no longer available.", "bad")
  other.hidden = false
  other.src = at("/clip/" + match.clip)
  pairLabels(takeLabel(info), takeLabel(match))
}
const showReview = () => {
  const info = T.info
  const approval = info.approval
  $("tapprove").hidden = !approval
  $("tapprove").disabled = approval?.status === "stale"
  $("tapprove").textContent = !approval ? "" : approval.status === "stale" ? "Outdated preview" : approval.status === "approved" ? "Withdraw approval" : "Approve " + approval.label
  const painted = $("tpainted")
  painted.hidden = info.studioStage !== "paint"
  if (painted.hidden) painted.removeAttribute("src")
  if (!painted.hidden) {
    painted.src = at("/shot/" + info.frames[0])
    pairLabels("Motion guide · 24 fps", "Painted start frame")
  }
  theater.querySelector('[data-act="use-take"]').hidden = Boolean(info.motionPreview)
  compare.replaceChildren(new Option("Compare with…", ""))
  if (info.previs?.preview) compare.add(new Option("Motion guide", info.previs.preview))
  if (info.original) compare.add(new Option("Original take", info.original))
  info.film?.takes.forEach((id, index) => {
    if (id !== info.id && id !== info.original) compare.add(new Option("Take " + (index + 1), id))
  })
  compare.hidden = compare.options.length < 2
}
$("tapprove").onclick = async () => {
  const info = T.info
  if (!info?.approval || info.approval.status === "stale") return
  const approve = info.approval.status === "pending"
  $("tapprove").disabled = true
  const done = await fetch(at("/action"), { method:"POST", headers:{"content-type":"application/json"},
    body:JSON.stringify({ kind: approve ? "approve-motion" : "withdraw-motion", id: info.id }) })
    .then((answer) => answer.json()).catch(() => ({message:"Could not save the decision. Reopen this preview to check."}))
  if (T.info !== info) return
  tsay(done.message, done.ok ? "ok" : "bad")
  if (!done.ok) return
  info.approval.status = approve ? "approved" : "pending"
  resetComparison()
  showReview()
  if (typeof stale === "function") stale()
}
const closeTheater = () => {
  resetComparison()
  T.opening++
  T.target = null
  tv.pause()
  tv.removeAttribute("src")
  tv.load()
  theater.hidden = true
  document.body.style.overflow = ""
  if (T.info) history.replaceState(null, "", "#" + T.info.id)
  T.info = null
  T.lines = []
}
tv.addEventListener("loadedmetadata", () => {
  const start = T.start
  T.start = null
  if (start && start.at > 0) tv.currentTime = Math.min(start.at, Math.max(0, duration() - 1 / (2 * T.fps)))
  if (start && start.play) tv.play().catch(() => {})
  drawMarks()
  showTime()
})
// The muted comparison belongs to the active theater. Starting a card stops both players.
// A card played once shows its player's own length from then on, in place of the record's.
document.addEventListener("play", (event) => {
  document.querySelectorAll("video").forEach((video) => {
    if (video === event.target || video.paused) return
    if ([tv, other].includes(event.target) && [tv, other].includes(video)) return
    video.pause()
  })
  const lead = event.target.closest(".lead.clip")
  if (lead) {
    event.target.controls = true
    lead.classList.add("played")
  }
}, true)
tv.addEventListener("seeked", showTime)
tv.addEventListener("play", () => { cancelAnimationFrame(T.raf); T.raf = requestAnimationFrame(tick) })
tv.addEventListener("pause", showTime)
$("tjump").addEventListener("submit", (event) => {
  event.preventDefault()
  const value = $("twhere").value.trim()
  const frame = /^#([1-9]\d*)$/.exec(value)
  const clock = /^(\d+):([0-5]?\d(?:\.\d+)?)$/.exec(value)
  const time = frame ? (Number(frame[1]) - 0.5) / T.fps : clock ? Number(clock[1]) * 60 + Number(clock[2]) : /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN
  if (!duration() || !(time >= 0 && time < pictureLength())) {
    tsay("Enter a position inside this clip in seconds, m:ss or #frame (starting at #1).", "bad")
    return $("twhere").select()
  }
  tsay("")
  seek(time)
  $("twhere").blur()
})
$("tpos").addEventListener("input", () => seek(Number($("tpos").value) / 10000 * duration()))
$("tplay").addEventListener("click", () => tv.paused ? tv.play() : tv.pause())
$("tfback").addEventListener("click", () => stepFrames(-1))
$("tffwd").addEventListener("click", () => stepFrames(1))
$("tsback").addEventListener("click", () => seek(tv.currentTime - 1))
$("tsfwd").addEventListener("click", () => seek(tv.currentTime + 1))
$("tspeed").addEventListener("change", () => { tv.playbackRate = Number($("tspeed").value) })
const markIn = () => { T.inAt = tv.currentTime; if (T.outAt !== null && T.outAt <= T.inAt) T.outAt = null; drawMarks(); showTime() }
const markOut = () => { T.outAt = tv.currentTime; if (T.inAt !== null && T.inAt >= T.outAt) T.inAt = null; drawMarks(); showTime() }
const toggleLoop = () => { T.loop = !T.loop; $("tloop").setAttribute("aria-pressed", String(T.loop)) }
$("tin").addEventListener("click", markIn)
$("tout").addEventListener("click", markOut)
$("tloop").addEventListener("click", toggleLoop)
$("tfull").addEventListener("click", () => document.fullscreenElement ? document.exitFullscreen() : $("theater").querySelector(".tstage").requestFullscreen())
$("tclose").addEventListener("click", closeTheater)
document.querySelector(".ttabs").addEventListener("click", (event) => { const tab = event.target.closest("[data-tab]"); if (tab) showTab(tab.dataset.tab) })
$("tpanel").addEventListener("click", (event) => {
  const verdict = event.target.closest("[data-finding]")
  if (verdict) {
    const status = verdict.dataset.status
    const reason = status === "accepted" ? prompt("Why can the film carry this?") : ""
    if (status === "accepted" && !reason) return
    return fetch(at("/action"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "finding", id: T.info.id, finding: verdict.dataset.finding, status, text: reason || undefined }) })
      .then((answer) => answer.json()).then((done) => { tsay(done.message, done.ok ? "ok" : "bad"); return fetch(at("/info", "&id=" + encodeURIComponent(T.info.id)), { cache: "no-store" }) })
      .then((answer) => answer.json()).then((info) => { T.info = info; showTab(T.tab) }).catch((error) => tsay("Could not do it: " + error.message, "bad"))
  }
  const line = event.target.closest(".line[data-t]")
  if (line) return seek(Number(line.dataset.t))
  const picture = event.target.closest("img")
  if (!picture) return
  const box = picture.getBoundingClientRect()
  const x = (event.clientX - box.left) / box.width
  const y = (event.clientY - box.top) / box.height
  if (picture.dataset.sheet && T.info.sheetTimes) {
    const count = Number(picture.dataset.sheet)
    const rows = Math.ceil(count / 4)
    const index = Math.min(count - 1, Math.floor(y * rows) * 4 + Math.floor(x * 4))
    return seek(T.info.sheetTimes[index])
  }
  // The spectrogram's plot sits inside its axes (about 11% to 88% across).
  if (picture.dataset.spectrum) seek(Math.min(1, Math.max(0, (x - 0.11) / 0.77)) * duration())
})
// The actions' forms: what each asks, its defaults from the take, and what is posted.
const stem = () => { const file = (T.info.file || T.info.id).split("/").pop(); return file.replace(/\.[^.]+$/, "") }
const folder = () => { const file = T.info.file || ""; return file.includes("/") && !file.startsWith(".nurel/") ? file.slice(0, file.lastIndexOf("/") + 1) : "" }
const FORMS = {
  "save-frame": () => ({ title: "Save the frame at " + tclock(tv.currentTime) + " (frame " + frameOf(tv.currentTime) + ") as a picture", path: folder() + stem() + "-" + tv.currentTime.toFixed(2) + "s.png", tell: false }),
  trim: () => T.inAt === null && T.outAt === null ? null : ({ title: "Save " + (T.inAt === null ? 0 : T.inAt).toFixed(2) + "-" + (T.outAt === null ? duration() : T.outAt).toFixed(2) + " s as a clip", path: folder() + stem() + "-trim.mp4", tell: true }),
  "use-take": () => ({ title: "Put this take in the project", path: T.info.file && !T.info.file.startsWith(".nurel/") ? T.info.file : folder() + stem() + ".mp4", tell: true, replace: true }),
  tell: () => ({ title: "Tell the agent that made it, at " + tclock(tv.currentTime), text: "What do you see here?", moment: true }),
  redo: () => ({ title: "Ask the agent to make it again", text: "What is wrong (optional)", moment: true, optional: true }),
  variation: () => ({ title: "Ask the agent for a variation", text: "What to change", optional: true }),
}
const closeForm = () => { $("tform").hidden = true; $("tform").textContent = ""; T.act = null }
const openForm = (kind) => {
  tv.pause()
  const spec = FORMS[kind]()
  if (!spec) return tsay("Mark In and Out first (I and O) to trim.", "bad")
  T.act = { kind, at: tv.currentTime, from: T.inAt === null ? 0 : T.inAt, to: T.outAt === null ? duration() : T.outAt }
  const form = $("tform")
  form.innerHTML = "<b>" + escapeText(spec.title) + "</b>"
    + (spec.path ? '<label>Path <input type="text" name="output" value="' + escapeText(spec.path) + '" spellcheck="false"></label>' : "")
    + (spec.text ? '<textarea name="text" placeholder="' + escapeText(spec.text) + '"></textarea>' : "")
    + (spec.moment ? '<label><input type="checkbox" name="moment" checked> Say the moment (' + tclock(tv.currentTime) + ")</label>" : "")
    + (spec.replace ? '<label><input type="checkbox" name="replace"> Replace the file if it is there</label>' : "")
    + (spec.tell !== undefined ? '<label><input type="checkbox" name="tell"' + (spec.tell ? " checked" : "") + "> Tell the agent</label>" : "")
    + '<div class="row"><button class="small" type="button" data-cancel="1">Cancel</button><button class="small" type="submit">' + (spec.path ? "Save" : "Send") + "</button></div>"
  form.hidden = false
  const first = form.querySelector("textarea, input[type=text]")
  if (first) first.focus()
}
document.querySelector(".tacts").addEventListener("click", (event) => { const button = event.target.closest("[data-act]"); if (button) openForm(button.dataset.act) })
$("tform").addEventListener("click", (event) => { if (event.target.closest("[data-cancel]")) closeForm() })
const frameImage = (canvasOnly = false) => {
  const canvas = document.createElement("canvas")
  canvas.width = tv.videoWidth
  canvas.height = tv.videoHeight
  canvas.getContext("2d").drawImage(tv, 0, 0)
  return canvasOnly ? canvas : canvas.toDataURL("image/png").split(",")[1]
}
$("tregion").onclick = () => {
  if (!T.info || tv.readyState < 2 || tv.seeking || !tv.videoWidth || !tv.videoHeight) return tsay("Wait for the video frame to finish loading.")
  tv.pause()
  try {
    const image = frameImage(true)
    const png = image.toDataURL("image/png").split(",")[1]
    openRegion({ id: T.info.id, at: tv.currentTime, png, image })
  } catch (error) { tsay("Could not select this frame: " + error.message, "bad") }
}
$("tform").addEventListener("submit", (event) => {
  event.preventDefault()
  const form = new FormData($("tform"))
  const act = T.act
  const body = { kind: act.kind, id: T.info.id, ...(form.get("output") !== null ? { output: form.get("output") } : {}), ...(form.get("text") !== null ? { text: form.get("text") } : {}),
    ...(act.kind === "save-frame" || form.get("moment") ? { at: act.at } : {}), ...(act.kind === "trim" ? { from: act.from, to: act.to } : {}),
    replace: form.get("replace") === "on", tell: form.get("tell") === "on" }
  if (act.kind === "save-frame") body.png = frameImage()
  tsay("Working…")
  fetch(at("/action"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((answer) => answer.json()).then((done) => {
    tsay(done.message, done.ok ? "ok" : "bad")
    if (done.ok) closeForm()
  }).catch((error) => tsay("Could not do it: " + error.message, "bad"))
})
addEventListener("keydown", (event) => {
  if (theater.hidden) return
  const editor = document.getElementById("region-editor")
  if (editor && (editor.open || !editor.hidden)) return
  event.stopImmediatePropagation()
  const typing = event.target.closest && event.target.closest("input[type=text], textarea, select")
  if (event.key === "Escape") { event.preventDefault(); return $("tform").hidden ? closeTheater() : closeForm() }
  if (typing || event.ctrlKey || event.metaKey || event.altKey) return
  const keys = { " ": () => tv.paused ? tv.play() : tv.pause(), k: () => tv.paused ? tv.play() : tv.pause(), ArrowLeft: () => event.shiftKey ? seek(tv.currentTime - 1) : stepFrames(-1), ArrowRight: () => event.shiftKey ? seek(tv.currentTime + 1) : stepFrames(1),
    ",": () => stepFrames(-1), ".": () => stepFrames(1), j: () => seek(tv.currentTime - 1), g: () => { $("twhere").focus(); $("twhere").select() }, i: markIn, o: markOut, l: toggleLoop, f: () => $("tfull").click(), s: () => openForm("save-frame"), t: () => openForm("tell"),
    "[": () => { const s = $("tspeed"); s.selectedIndex = Math.max(0, s.selectedIndex - 1); tv.playbackRate = Number(s.value) }, "]": () => { const s = $("tspeed"); s.selectedIndex = Math.min(s.options.length - 1, s.selectedIndex + 1); tv.playbackRate = Number(s.value) },
    Home: () => seek(0), End: () => seek(duration()), PageUp: () => stepTake(-1), PageDown: () => stepTake(1) }
  const run = keys[event.key.length === 1 ? event.key.toLowerCase() : event.key] || keys[event.key]
  if (run) { event.preventDefault(); run() }
}, true)
document.addEventListener("click", (event) => { const open = event.target.closest("[data-theater]"); if (open) { event.preventDefault(); openTheater(open.dataset.theater) } })
// A card shows its poster, a play button and its length until played (its player fetches nothing
// before, so its own controls would read 0:00); played, the player's controls take over.
document.addEventListener("click", (event) => {
  const start = event.target.closest(".lead.clip .cplay")
  if (!start) return
  const video = start.closest(".lead.clip").querySelector("video")
  video.controls = true
  video.play().catch(() => {})
})
const wide = $("wide")
if (wide) {
  wide.checked = localStorage.getItem("nurel-gallery-wide") === "1"
  document.body.classList.toggle("wide", wide.checked)
  wide.addEventListener("change", () => { document.body.classList.toggle("wide", wide.checked); localStorage.setItem("nurel-gallery-wide", wide.checked ? "1" : "0") })
}
const theaterRoute = () => { const m = new RegExp("^theater/(" + SHOT + ")$").exec(decodeURIComponent(location.hash.slice(1))); if (m) openTheater(m[1]) }
addEventListener("hashchange", theaterRoute)
theaterRoute()`
