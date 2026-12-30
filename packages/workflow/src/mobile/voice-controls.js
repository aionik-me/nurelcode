// The phone server embeds this function alongside mobileClient. No module state,
// browser speech services or persistent storage participate in a conversation.
export function voiceControls(window, host, liveVoice, voiceTurns) {
  const by = (id) => window.document.getElementById(id)
  const draft = by("draft")
  const dictate = by("dictate")
  const speaker = by("read-replies")
  const play = by("play-reply")
  const stop = by("voice-stop")
  const conversation = by("live-conversation")
  const automatic = by("auto-send")
  const hold = by("hold-to-talk")
  const skip = by("skip-reply")
  const note = by("voice-note")
  const limit = 8 * 1024 * 1024
  const types = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus", "audio/webm", "audio/ogg", "audio/wav"]
  const fileTypes = ["audio/webm", "audio/mp4", "audio/ogg", "audio/wav", "audio/mpeg", "audio/aac", "audio/flac"]
  const mime = window.isSecureContext && window.navigator.mediaDevices?.getUserMedia && window.MediaRecorder
    ? types.find((type) => !window.MediaRecorder.isTypeSupported || window.MediaRecorder.isTypeSupported(type)) : undefined
  let fileOnly = !mime
  let enabled = false
  let misses = 0
  let turns
  let autoSend = false
  let approvedSession
  let approvedHold
  let turn
  let active
  let muted
  const live = liveVoice?.(window, {
    autoSend: () => autoSend,
    ready: () => host.ready() && host.idle(), pause,
    message: (text) => {
      message(text)
      host.changed()
    },
    capture: (clip) => transcribe(begin(true, "transcribing", "Transcribing your turn…", { live: true }), clip),
  })

  function message(text = "") {
    note.hidden = !text
    note.textContent = text
  }

  function render() {
    const capture = active?.capture
    const recording = active?.phase === "recording" && !active.hold
    by("dictate-label").textContent = recording ? "Finish" : fileOnly ? "Choose audio" : "Dictate"
    dictate.title = fileOnly ? "Add a short audio file to your draft" : "Record up to 60 seconds for your draft"
    dictate.setAttribute("aria-pressed", String(recording))
    dictate.disabled = !host.ready() || live?.running || Boolean(capture && !recording)
    speaker.setAttribute("aria-pressed", String(enabled))
    speaker.disabled = live?.running || !enabled && !host.ready()
    dictate.hidden = Boolean(live?.running)
    speaker.hidden = Boolean(live?.running || capture || active?.phase === "blocked")
    by("voice").classList.toggle("live", Boolean(live?.running))
    play.hidden = active?.phase !== "blocked" && active?.phase !== "retry"
    play.textContent = active?.phase === "retry" ? "Retry to draft" : "Play reply"
    stop.hidden = !active && !live?.running && !muted
    stop.textContent = live?.running ? "Stop live" : capture ? "Cancel" : muted ? "End Talk" : "Stop"
    conversation.hidden = !live
    conversation.setAttribute("aria-pressed", String(Boolean(live?.running)))
    automatic.hidden = (!live?.available && fileOnly) || Boolean(live?.running || capture)
    automatic.setAttribute("aria-pressed", String(autoSend))
    automatic.textContent = autoSend ? "Auto-send on" : "Auto-send off"
    const holding = active?.hold && ["permission", "recording"].includes(active.phase)
    hold.hidden = fileOnly || Boolean(live?.running || capture && !active.hold)
    hold.disabled = !host.ready() || !host.idle() || Boolean(capture && !holding)
    hold.setAttribute("aria-pressed", String(Boolean(holding)))
    hold.textContent = !holding ? muted ? "Hold to talk · muted" : "Hold to talk" : active.pointer === undefined ? "Finish" : autoSend ? "Release to send" : "Release to draft"
    hold.title = autoSend ? "Hold to speak and release to send to Main" : "Hold to speak and release to add to draft"
    conversation.title = live?.running ? "Stop live conversation" : autoSend ? "Talk to Main · Auto-send" : "Dictate to draft"
    conversation.setAttribute("aria-label", conversation.title)
    conversation.disabled = !live?.running && (!host.ready() || !host.idle() || Boolean(capture))
    skip.hidden = !active?.live || !["loading", "playing", "blocked"].includes(active.phase)
    by("voice").hidden = false
  }

  function current(op) {
    return active === op && host.ready() && op.session === host.session()
  }

  function discard(text = "") {
    window.clearTimeout(turn?.timer)
    turn?.controller?.abort()
    turn = undefined
    const op = active
    active = undefined
    if (op) {
      window.clearTimeout(op.timer)
      window.clearTimeout(op.warning)
      op.request?.abort()
      op.picker?.remove()
      if (op.recorder) {
        op.recorder.onstop = op.recorder.ondataavailable = op.recorder.onerror = null
        if (op.recorder.state === "recording") op.recorder.stop()
      }
      op.stream?.getTracks().forEach((track) => track.stop())
      if (op.audio) {
        op.audio.onended = op.audio.onerror = null
        op.audio.pause()
        op.audio.removeAttribute("src")
        op.audio.load()
      }
      if (op.url) window.URL.revokeObjectURL(op.url)
    }
    message(text)
    host.changed()
  }

  function begin(capture, phase, text, options) {
    discard()
    const op = { session: host.session(), capture, phase, ...options }
    active = op
    message(text)
    host.changed()
    return op
  }

  function reset() {
    autoSend = false
    approvedSession = undefined
    approvedHold = undefined
    enabled = false
    pause()
  }

  function releaseMic() {
    muted?.getTracks().forEach(track => track.stop())
    muted = undefined
  }

  function pause(text) {
    releaseMic()
    misses = 0
    turns = undefined
    live?.stop()
    discard(text)
  }

  function fail(op, text) {
    if (op.live) return pause(text)
    discard(text)
  }

  function ended(op) {
    if (op.live) live.interrupt()
    discard()
    if (op.live) live.listen()
  }

  function wants(ticket) {
    return Boolean(ticket && turn === ticket && (ticket.live ? live.running : ticket.hold ? autoSend : enabled))
  }

  async function post(op, route, body, type) {
    op.request = new window.AbortController()
    op.timer = window.setTimeout(() => {
      if (active === op) op.request.abort()
    }, 90000)
    const response = await window.fetch(route, {
      method: "POST", body, headers: { "Content-Type": type },
      credentials: "same-origin", redirect: "error", cache: "no-store", signal: op.request.signal,
    })
    if (response.status === 401 && current(op)) host.expired()
    if (!response.ok) throw new Error("Voice request failed")
    return response
  }

  async function transcribe(op, clip) {
    if (!current(op)) return
    if (!clip?.size || clip.size > limit) return fail(op, "Choose a nonempty clip up to 8 MB.")
    const type = clip.type.split(";")[0].toLowerCase()
    const format = type === "audio/x-wav" ? "audio/wav" : ["audio/x-m4a", "audio/m4a"].includes(type) ? "audio/mp4" : type
    if (!fileTypes.includes(format)) {
      return fail(op, "Choose a supported audio file, such as WAV or MP3.")
    }
    op.phase = "transcribing"
    message(!op.draftOnly && (op.live || op.hold && autoSend) ? "Transcribing your turn…" : "Transcribing to draft…")
    host.changed()
    try {
      const response = await post(op, "voice/transcribe", clip, format)
      const data = await response.json()
      if (!current(op)) return
      const text = typeof data.text === "string" && data.text.trim()
      if (op.live && (!text || !turns?.accepts(text))) {
        if (++misses >= 3) return pause("No clear speech in three turns. Check your microphone and try again.")
        discard("No clear words. Nothing sent. Listening again…")
        return live.listen(900)
      }
      if (!text && !op.hold) return fail(op, "No speech detected. Try again or type below.")
      if (!text) throw new Error("Empty transcript")
      if (op.live) misses = 0
      if (!op.draftOnly && (op.live || op.hold) && autoSend) {
        if (text.length > draft.maxLength) return pause("The spoken turn was too long. Start again with a shorter message.")
        discard("Sending your spoken turn…")
        if (!await host.send(text, op.hold) && live?.running) pause("Live conversation paused. Check the chat before starting again.")
        return
      }
      // Preserve edits made during recording or upload. Only the composer sends.
      const next = draft.value + (draft.value && !/\s$/.test(draft.value) ? " " : "") + text
      if (next.length > draft.maxLength) return fail(op, "That transcript won't fit. Shorten your draft and try again.")
      draft.value = next
      discard(op.draftOnly ? "Recording saved to draft. Nothing sent." : "Added to draft. Review before sending.")
      if (op.live) return live.listen(0)
      draft.focus({ preventScroll: true })
      draft.setSelectionRange(next.length, next.length)
    } catch {
      if (!current(op)) return
      if (!op.hold) return fail(op, "Couldn't transcribe this clip. Try again or type below.")
      window.clearTimeout(op.timer)
      op.phase = "retry"
      op.draftOnly = true
      op.clip = clip
      message("Transcription failed. Retry this recording or cancel to discard it.")
      host.changed()
    }
  }

  function choose() {
    const op = begin(true, "choosing", "Choose up to 60 seconds of audio for your draft.")
    const picker = window.document.createElement("input")
    op.picker = picker
    picker.type = "file"
    picker.accept = [...fileTypes, ".m4a", ".wav"].join(",")
    picker.hidden = true
    picker.oncancel = () => { if (current(op)) discard() }
    picker.onchange = () => {
      if (!current(op)) return
      const clip = picker.files[0]
      if (!clip) return discard()
      return transcribe(op, clip)
    }
    by("voice").append(picker)
    picker.click()
  }

  async function record(push = false, pointer) {
    if (!push || !muted?.active) releaseMic()
    const op = begin(true, "permission", muted ? "" : "Waiting for microphone permission…", { hold: push, pointer })
    try {
      const stream = muted ?? await window.navigator.mediaDevices.getUserMedia({ audio: true })
      if (!current(op)) {
        stream.getTracks().forEach((track) => track.stop())
        return
      }
      muted = undefined
      op.stream = stream
      const recorder = new window.MediaRecorder(stream, { mimeType: mime })
      op.recorder = recorder
      const parts = []
      let size = 0
      recorder.ondataavailable = (event) => {
        if (!current(op) || !event.data.size) return
        size += event.data.size
        if (size > limit) return discard("Recording exceeded 8 MB. Try a shorter clip.")
        parts.push(event.data)
      }
      recorder.onstop = () => {
        if (!current(op)) return
        window.clearTimeout(op.timer)
        if (op.phase !== "finishing") return discard("Recording was interrupted. Try again or type below.")
        if (!op.draftOnly && op.hold && autoSend && approvedHold !== op.session) {
          if (!window.confirm("With Auto-send on, releasing Hold to talk sends your words to Main and reads the reply aloud. Send this recording?")) return discard("Recording cancelled.")
          if (!current(op)) return
          approvedHold = op.session
        }
        if (op.hold && stream.active && !window.document.hidden) muted = stream
        else stream.getTracks().forEach(track => track.stop())
        op.stream = undefined
        return transcribe(op, new window.Blob(parts, { type: recorder.mimeType || mime }))
      }
      recorder.onerror = () => { if (current(op)) discard("Recording failed. Try again or type below.") }
      stream.getAudioTracks().forEach(track => { track.enabled = true })
      recorder.start(1000)
      op.phase = "recording"
      // Leave two seconds for the browser to flush the final encoded packet.
      if (op.hold) op.warning = window.setTimeout(() => {
        if (current(op) && op.phase === "recording") message("15 seconds left · then saved to draft")
      }, 103000)
      op.timer = window.setTimeout(() => {
        if (!current(op)) return
        op.pointer = undefined
        op.draftOnly = true
        finish(op)
      }, op.hold ? 118000 : 60000)
      message(!op.hold ? "Recording · Finish to add to draft · 60 seconds max"
        : pointer === undefined ? "Recording · Tap Finish when done" : "Recording · Drag away to cancel")
      host.changed()
    } catch (error) {
      if (!current(op)) return
      fileOnly = true
      if (error.name === "NotAllowedError") return discard("Microphone blocked. Allow Microphone in site settings and reload, or choose audio.")
      discard("Microphone unavailable. Choose an audio file or type below.")
    }
  }

  function finish(op) {
    if (op.phase !== "recording" || op.recorder.state !== "recording") return
    op.phase = "finishing"
    op.recorder.stop()
    // Disable the track immediately, before encoding or any network activity.
    if (op.hold) op.stream.getAudioTracks().forEach(track => { track.enabled = false })
    host.changed()
  }

  async function listen(op) {
    op.phase = "playing"
    message("Speaking summary…")
    render()
    try {
      if (op.live) return await live.play(op.audioBlob, () => { if (current(op)) ended(op) },
        () => { if (current(op)) discard() })
      await op.audio.play()
    } catch (error) {
      if (!current(op)) return
      if (error.name !== "NotAllowedError") return fail(op, "This reply couldn't play.")
      op.phase = "blocked"
      message("Your browser needs a tap to play this reply.")
      render()
    }
  }

  async function reply(id, receipt, liveTurn) {
    const op = begin(false, "loading", "Preparing summary…", { live: liveTurn })
    try {
      const response = await post(op, "voice/reply", JSON.stringify({ id, receipt }), "application/json")
      if (!current(op)) return
      if (response.status === 204) return ended(op)
      const audio = await response.blob()
      if (!current(op)) return
      window.clearTimeout(op.timer)
      if (!audio.size || audio.type.split(";")[0] !== "audio/mpeg") return fail(op, "No playable reply was returned.")
      if (op.live) {
        op.audioBlob = audio
        op.timer = window.setTimeout(() => {
          if (current(op)) fail(op, "Live conversation paused. This reply took too long to play.")
        }, 90000)
        return listen(op)
      }
      op.url = window.URL.createObjectURL(audio)
      op.audio = new window.Audio(op.url)
      op.audio.onended = () => { if (current(op)) ended(op) }
      op.audio.onerror = () => { if (current(op)) fail(op, "This reply couldn't play.") }
      await listen(op)
    } catch {
      if (current(op)) fail(op, "Couldn't read the reply. The text is still available.")
    }
  }

  dictate.onclick = () => {
    if (!host.ready()) return
    if (active?.hold) return
    if (active?.phase === "recording") return finish(active)
    if (active?.capture) return
    if (fileOnly) return choose()
    return record()
  }
  hold.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0 || hold.disabled || active?.capture) return
    event.preventDefault()
    hold.setPointerCapture(event.pointerId)
    return record(true, event.pointerId)
  }
  hold.onpointermove = hold.onpointerup = event => {
    if (active?.pointer !== event.pointerId) return
    const rect = hold.getBoundingClientRect()
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
      return discard("Recording cancelled.")
    }
    if (event.type !== "pointerup") return
    if (active.phase === "permission") return discard("Hold again after granting microphone access.")
    active.pointer = undefined
    finish(active)
  }
  hold.onpointercancel = hold.onlostpointercapture = event => {
    if (active?.pointer === event.pointerId) discard("Recording cancelled.")
  }
  hold.oncontextmenu = event => event.preventDefault()
  hold.onclick = event => {
    if (event.detail || event.pointerType || hold.disabled) return
    if (active?.hold && active.pointer === undefined) {
      if (active.phase === "permission") return discard("Recording cancelled.")
      return finish(active)
    }
    if (!active?.capture) void record(true)
  }
  window.addEventListener("blur", () => {
    if (muted) {
      releaseMic()
      render()
    }
    if (active?.hold && active.phase === "finishing") active.stream?.getTracks().forEach(track => track.stop())
    if (active?.hold && ["permission", "recording"].includes(active.phase)) discard("Recording cancelled.")
  })
  speaker.onclick = () => {
    if (enabled) return reset()
    if (!host.ready()) return
    enabled = true
    message("You’ll hear a summary of Main’s next answers. Full replies stay in chat.")
    render()
  }
  automatic.onclick = () => {
    if (!host.ready() || live?.running || active?.capture) return
    autoSend = !autoSend
    approvedSession = undefined
    approvedHold = undefined
    if (turn?.hold) return discard()
    render()
  }
  conversation.onclick = () => {
    if (live?.running) return pause()
    if (!live?.available) return message(window.isSecureContext ? "Live microphone input is unavailable in this browser. Choose audio or type below." : "Microphone blocked on HTTP. Open the private HTTPS link or choose an audio file.")
    if (!host.ready() || !host.idle()) return
    if (autoSend && approvedSession !== host.session() && !window.confirm("Live conversation automatically sends what you say to Main after a pause and speaks a summary of each reply. The mic stays on through silence and during replies so you can speak to interrupt. Nearby speech can also be sent. Start listening?")) return
    if (autoSend) approvedSession = host.session()
    releaseMic()
    discard()
    turns = voiceTurns()
    void live.start()
  }
  stop.onclick = () => pause()
  skip.onclick = () => { if (active?.live) ended(active) }
  play.onclick = () => {
    if (!active || !current(active)) return
    if (active.phase === "retry") return transcribe(active, active.clip)
    if (active.phase === "blocked") return listen(active)
  }

  return {
    render, reset,
    get live() { return Boolean(live?.running) },
    get capturing() { return Boolean(active?.capture) },
    sending(spoken, push) {
      if (!spoken && live?.running) pause()
      else discard()
      if (!host.ready() || (spoken ? !push && !live?.running : !enabled)) return
      turn = spoken ? { live: !push, hold: push, controller: new window.AbortController() } : {}
      return turn
    },
    wants,
    sent(ticket, id, receipt) {
      if (!wants(ticket) || !id || !receipt) return
      Object.assign(turn, { id, receipt })
      if (ticket.live || ticket.hold) {
        ticket.timer = window.setTimeout(() => pause("Voice timed out while waiting for Main. Check the chat."), 120000)
        message("Waiting for Main’s reply…")
      }
    },
    snapshot(data, streaming) {
      if (turn?.hold && (data.activity?.failed || data.activity?.waiting)) return discard("Check Main’s status in the chat.")
      if (live?.running && (data.activity?.failed || data.activity?.waiting)) return pause("Live conversation paused. Check Main’s status in the chat.")
      if (live?.running && !turn && !active && data.selected && data.selected.state !== "idle") return pause("Live conversation paused while Main is working.")
      if (streaming || !turn?.receipt || !wants(turn) || !host.ready() || turn.id !== host.session() ||
          data.selected?.id !== turn.id || data.selected.state !== "idle" || data.activity?.failed || data.activity?.waiting) return
      const last = data.messages.at(-1)
      if (last?.role !== "assistant" || last.answerTo !== turn.receipt || !last.text?.trim() || last.truncated && !last.voiceComplete || last.error ||
          (last.agent && !["main", "Main", "nurel"].includes(last.agent))) return
      // Consume before the first await. Neither repeated snapshots nor live deltas may replay this turn.
      if (turn.live) turns.speaking(last.text.split(/\n\s*\n/, 1)[0])
      return reply(turn.id, turn.receipt, turn.live)
    },
  }
}
