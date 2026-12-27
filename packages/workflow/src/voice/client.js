// Served as a module with no runtime or provider configuration in the browser.
export function voiceClient(window) {
  const document = window.document
  const by = (id) => document.getElementById(id)
  const token = window.location.hash.slice(1)
  window.history.replaceState(null, "", "/")
  const text = by("text")
  const provider = by("provider")
  const microphone = by("microphone")
  const audio = by("audio")
  const synthesis = window.speechSynthesis
  const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition
  const mode = { listen: false, draft: "", reply: "", capabilities: {}, id: undefined, closed: false }
  let task
  let mime

  const notice = (message, error = false) => {
    mode.hasNotice = true
    by("status").classList.toggle("error", error)
    by("status").textContent = message
  }
  const call = async (route, input, signal) => {
    const recording = route === "transcribe"
    const response = await window.fetch("/" + route, {
      method: "POST", keepalive: route === "end", signal: signal ? window.AbortSignal.any([signal, window.AbortSignal.timeout(route === "insert" ? 15000 : 90000)]) : window.AbortSignal.timeout(10000), redirect: "error", cache: "no-store",
      headers: { authorization: "Bearer " + token, "content-type": recording ? input.type : "application/json" },
      body: recording ? input : JSON.stringify(input ?? {}),
    })
    if (response.status === 204) return
    if (response.status === 410 || response.status === 403) throw new Error("This link has expired. Open /voice again.")
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || "Voice request failed. Try again.")
    return route === "speak" ? response.blob() : response.json()
  }
  const ready = () => {
    by("insert").disabled = by("play").disabled = !!task || !text.value.trim()
    by("play").disabled ||= !provider.value
    by("latest").disabled = !!task
    microphone.disabled = !!task
    by("inputs").hidden = mode.listen || provider.value !== "connect" || microphone.options.length < 2
    by("record").disabled = mode.listen || provider.value === "keyboard" || !!task && !task.finish
    by("record").textContent = task?.finish ? "Finish dictation" : "Start dictation"
    by("draft").disabled = by("listen").disabled = provider.disabled = text.readOnly = !!task
    by("cancel").hidden = !task || task.inserting
    by("wave").classList.toggle("busy", !!task)
    by("end").disabled = !!task?.inserting
  }
  const stop = () => {
    const old = task
    task = undefined
    old?.controller.abort()
    old?.cleanup?.()
    if (audio.src) {
      audio.pause()
      window.URL.revokeObjectURL(audio.src)
      audio.removeAttribute("src")
      audio.hidden = true
    }
    options()
  }
  const run = async (message, work, inserting = false) => {
    if (task || mode.closed) return
    const request = { controller: new window.AbortController(), inserting }
    task = request
    ready()
    notice(message)
    try {
      const status = await work(request, request.controller.signal)
      if (task === request) notice(status)
    } catch (error) {
      if (task === request && error.name === "OverconstrainedError") return notice("Microphone unavailable. Choose another input.", true)
      if (task === request && error.name === "NotAllowedError") return notice("Microphone blocked. Allow Microphone in this site’s settings and your browser’s device permissions.", true)
      if (task === request) notice(inserting && ["TypeError", "TimeoutError"].includes(error.name) ? "Delivery uncertain. Check your draft before retrying." : error.name === "TypeError" ? "Connection lost. Reopen /voice in the terminal." : error.message, true)
    } finally {
      if (task === request) stop()
    }
  }
  const local = () => synthesis?.getVoices().filter((voice) => voice.localService) ?? []
  const privacy = () => {
    by("record").hidden = mode.listen || provider.value === "keyboard"
    by("privacy").textContent = mode.listen
      ? !provider.value ? "No voice available. Check device voices or reopen /voice after setting up Nurel Connect."
        : provider.value.startsWith("device:") ? "Playback uses a voice installed on this device." : "Read aloud sends this text to your project’s Nurel Connect gateway."
      : provider.value === "browser" ? "Your browser may send audio to its speech service. Only Add to draft sends text to the terminal."
        : provider.value === "connect" ? "Finish dictation sends the recording to Nurel Connect. Cancel discards it. Up to 60 seconds."
        : "Use your device’s keyboard dictation in the box above, or type a draft."
    ready()
  }
  const options = () => {
    if (task) return
    const previous = mode.listen ? mode.voice : mode.input
    const items = []
    if (mode.listen) {
      local().forEach((voice) => items.push(["device:" + voice.voiceURI, "Device · " + voice.name]))
      for (const voice of mode.capabilities.speech?.voices ?? []) items.push(["connect:" + voice, "Connect · " + voice])
    } else {
      if (mime) items.push(["connect", "Nurel Connect"])
      items.push(["keyboard", "Keyboard"])
      if (Recognition) items.push(["browser", "Browser dictation (may send audio)"])
    }
    provider.replaceChildren(...items.map(([id, label]) => new window.Option(label, id)))
    if (items.some(([id]) => id === previous)) provider.value = previous
    if (!mode.listen && mime && mode.input === undefined) mode.input = "connect"
    by("source").hidden = items.length <= (mode.listen ? 0 : 1)
    privacy()
  }
  const select = (listen) => {
    if (task || mode.listen === listen) return
    mode[mode.listen ? "reply" : "draft"] = text.value
    mode.listen = listen
    text.value = listen ? mode.reply : mode.draft
    text.placeholder = listen ? "Load the latest reply or enter something to read aloud." : "Start dictating, use keyboard dictation or type here."
    by("draft").setAttribute("aria-pressed", String(!listen))
    by("listen").setAttribute("aria-pressed", String(listen))
    by("label").textContent = listen ? "Text to read" : "Your draft"
    by("source").querySelector("label").textContent = listen ? "Voice" : "Input"
    by("insert").hidden = listen
    by("latest").hidden = by("play").hidden = !listen
    notice(listen ? "Edit the text before playing it." : "Your text stays editable.")
    options()
  }
  const append = (words) => {
    const joined = [text.value.trimEnd(), words.trim()].filter(Boolean).join(" ")
    if (!words.trim()) throw new Error("No speech detected. Try a shorter phrase.")
    if (joined.length > text.maxLength) throw new Error("The draft is too long. Add the existing text first.")
    text.value = joined
    mode.id = undefined
    return "Check the wording, then add it to your draft."
  }
  function dictate(request) {
    return new Promise((resolve, reject) => {
      const recognition = new Recognition()
      recognition.lang = window.navigator.language
      recognition.continuous = true
      const results = []
      recognition.onresult = (event) => {
        for (let i = event.resultIndex; i < event.results.length; i++) {
          if (event.results[i].isFinal) results[i] = event.results[i][0].transcript
        }
        if (task === request) notice(results.join(" ") || "Listening…")
      }
      recognition.onerror = () => reject(new Error("Browser dictation unavailable. Check microphone access or use keyboard dictation."))
      recognition.onend = () => resolve(results.join(" "))
      request.finish = () => recognition.stop()
      const timeout = window.setTimeout(request.finish, 60000)
      request.cleanup = () => { window.clearTimeout(timeout); recognition.abort() }
      recognition.start()
      ready()
    })
  }
  // Device discovery is optional. A browser can deny enumeration while
  // still allowing recording through its own input picker.
  const refreshInputs = () => listInputs().catch(() => {})
  async function listInputs() {
    const devices = await window.navigator.mediaDevices.enumerateDevices?.()
    if (mode.closed || !devices) return
    const selected = microphone.value
    const inputs = devices.filter(item => item.kind === "audioinput" && item.label && item.deviceId && item.deviceId !== "default")
    microphone.replaceChildren(new window.Option("System default", ""),
      ...inputs.map(item => new window.Option(item.label, item.deviceId)))
    if (selected && !inputs.some(item => item.deviceId === selected))
      microphone.add(new window.Option("Disconnected · choose another", selected))
    microphone.value = selected
    ready()
  }
  async function record(request, signal) {
    const audio = microphone.value ? { deviceId: { exact: microphone.value } } : true
    const stream = await window.navigator.mediaDevices.getUserMedia({ audio, video: false })
    refreshInputs()
    const release = () => stream.getTracks().forEach((track) => track.stop())
    try {
      signal.throwIfAborted()
      const recorder = new window.MediaRecorder(stream, { mimeType: mime })
      const chunks = []
      const limit = Math.min(8 * 1024 * 1024, mode.capabilities.transcription.maxBytes)
      const blob = await new Promise((resolve, reject) => {
        let total = 0
        let confirmed = false
        request.finish = () => {
          if (recorder.state === "inactive") return
          confirmed = true
          recorder.stop()
        }
        const timeout = window.setTimeout(() => reject(new Error("Time limit reached. Recording discarded.")), 60000)
        request.cleanup = () => { window.clearTimeout(timeout); release() }
        recorder.ondataavailable = (event) => {
          total += event.data.size
          if (total > limit) return reject(new Error("Recording too large. Try a shorter phrase."))
          chunks.push(event.data)
        }
        recorder.onerror = () => reject(new Error("Recording interrupted."))
        recorder.onstop = () => confirmed ? resolve(new window.Blob(chunks, { type: mime })) : reject(new Error("Recording interrupted. Nothing sent."))
        recorder.start(1000)
        ready()
        notice("Recording…")
      })
      release()
      signal.throwIfAborted()
      request.finish = undefined
      ready()
      notice("Transcribing on Connect…")
      return (await call("transcribe", blob, signal)).text
    } finally { release() }
  }
  const read = async (request, signal) => {
    const device = provider.value.startsWith("device:")
    const voice = device ? local().find((entry) => entry.voiceURI === provider.value.slice(7)) : provider.value.slice(8)
    if (!voice) throw new Error("Select an available voice.")
    const limit = device ? 220 : mode.capabilities.speech.maxChars
    // Connect counts Unicode code points. Keep both halves of a non-BMP
    // character together, including when a long word spans multiple requests.
    const characters = Array.from(text.value.trim())
    let offset = 0
    while (offset < characters.length) {
      signal.throwIfAborted()
      const chunk = characters.slice(offset, offset + limit)
      const sentence = chunk.findLastIndex((char, index) => char === "\n" || ".!?。！？".includes(char) && /\s/.test(characters[offset + index + 1]))
      const space = chunk.findLastIndex((char) => /\s/.test(char))
      const count = offset + limit >= characters.length ? chunk.length : sentence >= limit / 3 ? sentence + 1 : space > 0 ? space : limit
      const line = chunk.slice(0, count).join("").trimEnd()
      offset += count
      while (offset < characters.length && /\s/.test(characters[offset])) offset++
      if (device) {
        await new Promise((resolve, reject) => {
          const speech = new window.SpeechSynthesisUtterance(line)
          speech.voice = voice
          speech.onend = resolve
          speech.onerror = () => reject(new Error("Playback stopped. Choose another voice."))
          request.cleanup = () => synthesis.cancel()
          synthesis.speak(speech)
        })
        continue
      }
      notice("Preparing speech on Connect…")
      const bytes = await call("speak", { text: line, voice }, signal)
      signal.throwIfAborted()
      if (audio.src) window.URL.revokeObjectURL(audio.src)
      audio.src = window.URL.createObjectURL(bytes)
      audio.hidden = false
      await new Promise((resolve, reject) => {
        audio.onended = resolve
        audio.onerror = () => reject(new Error("Could not play the returned audio."))
        request.cleanup = resolve
        notice("Playing…")
        void audio.play().catch(() => { if (task === request) notice("Press Play on the audio control.") })
      })
    }
    return "Playback complete."
  }
  by("draft").onclick = () => select(false)
  by("listen").onclick = () => select(true)
  text.oninput = () => { if (!mode.listen) mode.id = undefined; ready() }
  provider.onchange = () => {
    mode[mode.listen ? "voice" : "input"] = provider.value
    privacy()
  }
  by("record").onclick = () => {
    if (task?.finish) return task.finish()
    const input = mode.input
    if (mode.listen || input !== provider.value || (input !== "browser" && input !== "connect")) return
    return run("Listening…", async (request, signal) => {
      const words = input === "browser" ? await dictate(request) : await record(request, signal)
      signal.throwIfAborted()
      return append(words)
    })
  }
  by("latest").onclick = () => {
    if (text.value.trim() && !window.confirm("Replace the text to read with the latest reply?")) return
    return run("Getting the last reply…", async (_, signal) => {
      const reply = await call("reply", undefined, signal)
      signal.throwIfAborted()
      if (!reply.text) return "No completed reply to read yet."
      text.value = reply.text
      return reply.truncated ? "The reply was shortened. Check it before playing." : "Ready to read."
    })
  }
  by("insert").onclick = () => run("Adding to draft…", async (_, signal) => {
    mode.id ??= window.crypto.randomUUID()
    await call("insert", { id: mode.id, text: text.value }, signal)
    text.value = ""
    mode.id = undefined
    return "Added to your terminal draft. Press Enter there to send."
  }, true)
  by("play").onclick = () => run("Playing…", read)
  by("cancel").onclick = () => { stop(); notice("Stopped.") }
  const session = new window.AbortController()
  const end = (expired = false) => {
    if (mode.closed) return
    mode.closed = true
    session.abort()
    stop()
    text.value = expired ? mode.listen ? mode.draft : text.value : ""
    mode.draft = mode.reply = ""
    text.readOnly = true
    by("label").textContent = "Your draft"
    document.querySelectorAll("button,select").forEach((el) => { el.disabled = true })
    notice(text.value ? "Session expired. Copy your draft before reopening /voice." : "Session ended. Reopen /voice to start again.")
    void call("end").catch(() => {})
  }
  by("end").onclick = () => end()
  window.addEventListener("pagehide", () => end())
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && task && !mode.listen && !task.inserting) { stop(); notice("Dictation stopped when you left this tab.") }
  })
  window.setTimeout(() => end(true), 15 * 60000)
  for (let i = 0; i < 23; i++) {
    const bar = document.createElement("i")
    bar.style.setProperty("--height", (6 + Math.round(23 * Math.abs(Math.sin(i * 2.76) * Math.sin(i / 7)))) + "px")
    bar.style.setProperty("--delay", -(i % 13) * 73 + "ms")
    by("wave").append(bar)
  }
  if (!token) return end()
  // Closing a session also has to release a microphone that is still in
  // use by browser recognition, even if there is no Connect upload due.
  void window.fetch("/session", {
    method: "POST", headers: { authorization: "Bearer " + token },
    signal: session.signal, redirect: "error", cache: "no-store",
  }).then((response) => response.text()).then(() => end(true), () => end(true))
  synthesis?.addEventListener("voiceschanged", () => { if (mode.listen && !mode.closed) options() })
  options()
  void call("capabilities").then((capabilities) => {
    if (mode.closed) return
    mode.capabilities = capabilities
    if (window.navigator.mediaDevices?.getUserMedia && window.MediaRecorder?.isTypeSupported)
      mime = capabilities.transcription?.formats.find((format) => window.MediaRecorder.isTypeSupported(format))
    options()
    if (mime) {
      refreshInputs()
      window.navigator.mediaDevices.addEventListener?.("devicechange", refreshInputs, { signal: session.signal })
    }
    if (!task && !mode.hasNotice) notice("Connected to your terminal.")
  }, (error) => { if (!mode.closed && !task && !mode.hasNotice) notice(error.message, true) })
}
