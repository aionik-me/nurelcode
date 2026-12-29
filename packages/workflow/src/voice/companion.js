// Permission belongs to this Mac and this socket. No remote command chooses
// a device, recording path, executable or the words in the consent dialog.
export function companionAudio({ open, pressed, destination }) {
  let active
  const close = (session) => {
    if (!active || active.session !== session) return
    const current = active
    active = undefined
    clearTimeout(current.timer)
    current.life.abort()
    current.audio?.close()
  }
  const owner = (message, session) => {
    if (!active || active.session !== session || active.id !== message.talkID) throw new Error("This voice session is closed.")
    return active
  }
  const use = async (message, session, work) => {
    const current = owner(message, session)
    if (!current.audio || current.job) throw new Error("The audio device is busy.")
    clearTimeout(current.timer)
    const job = new AbortController()
    current.job = job
    try {
      const signal = AbortSignal.any([job.signal, current.life.signal])
      const reply = await work(current.audio, signal)
      signal.throwIfAborted()
      return reply
    } finally {
      current.job = undefined
      if (current === active) {
        current.timer = setTimeout(() => close(session), current.capture ? 35000 : 300000)
        current.timer.unref?.()
      }
    }
  }
  return {
    close,
    operations: !open ? {} : {
      "talk.open": async (message, session) => {
        if (typeof message.talkID !== "string" || !/^[0-9a-f]{32}$/.test(message.talkID)) throw new Error("Invalid voice session.")
        if (active) throw new Error("Finish the current conversation on this Mac first.")
        const current = { session, id: message.talkID, life: new AbortController() }
        active = current
        try {
          await pressed("Start Talk from the active SSH terminal.")
          current.life.signal.throwIfAborted()
          const audio = await open({ signal: current.life.signal, confirm: true, destination, captureOnly: message.captureOnly === true })
          if (active !== current) {
            audio.close()
            throw new Error("Talk was cancelled.")
          }
          current.audio = audio
          current.timer = setTimeout(() => close(session), 35000)
          current.timer.unref?.()
          return { renew: true, bargeIn: audio.bargeIn === true }
        } catch (error) {
          if (active === current) close(session)
          throw error
        }
      },
      // Keep one recorder open across bounded SSH requests. Only the owning
      // client can renew it. Both ends must allow in-progress captions.
      "talk.listen": (message, session) => use(message, session, async (audio, signal) => {
        const current = owner(message, session)
        if (!message.monitor) {
          return { data: (await audio.listen({ signal: AbortSignal.any([signal, AbortSignal.timeout(55000)]) }))?.toString("base64") }
        }
        const capture = current.capture ??= { update: Promise.withResolvers() }
        if (!capture.result) {
          const show = (phase) => {
            capture.phase = phase
            capture.update.resolve()
          }
          const preview = message.captions === true && audio.captions === true ? bytes => {
            capture.preview = bytes.toString("base64")
            capture.update.resolve()
          } : undefined
          capture.result = audio.listen({ signal: current.life.signal, show, preview }).then(
            (bytes) => {
              capture.done = true
              capture.data = bytes?.toString("base64")
            },
            (error) => { capture.error = error },
          ).then(() => capture.update.resolve())
        }
        const heartbeat = setTimeout(() => capture.update.resolve(), 20000)
        await capture.update.promise
        clearTimeout(heartbeat)
        if (capture.error) throw capture.error
        if (capture.done) {
          if (audio.releaseMic) await audio.pause?.()
          current.capture = undefined
          return { data: capture.data }
        }
        capture.update = Promise.withResolvers()
        const preview = capture.preview
        capture.preview = undefined
        return { pending: true, phase: capture.phase, ...(preview && { preview }) }
      }),
      "talk.wait": (message, session) => use(message, session, async () => {
        if (owner(message, session).capture) throw new Error("Finish listening before waiting.")
        return {}
      }),
      "talk.play": (message, session) => use(message, session, async (audio, signal) => {
        if (typeof message.data !== "string" || message.data.length > 24 * 1024 * 1024) throw new Error("Invalid voice playback.")
        const bytes = Buffer.from(message.data, "base64")
        const { validWav } = await import("../voice-connect.js")
        if (!validWav(bytes)) throw new Error("Invalid voice playback.")
        signal.throwIfAborted()
        await audio.play(bytes, { signal, interruptible: message.interruptible === true })
        return {}
      }),
      "talk.interrupt": (message, session) => {
        owner(message, session).job?.abort()
        return {}
      },
      "talk.close": (message, session) => {
        owner(message, session)
        close(session)
        return {}
      },
    },
  }
}

export async function remoteAudio(link, talkID, signal, captureOnly = false) {
  const request = (op, data) => link.request("talk." + op, { talkID, ...data }, { timeout: 65000 })
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    signal.removeEventListener("abort", close)
    void request("close").catch(() => {})
  }
  signal.throwIfAborted()
  signal.addEventListener("abort", close, { once: true })
  const opened = await request("open", { captureOnly }).catch((error) => { close(); throw error })
  signal.throwIfAborted()
  return {
    close,
    bargeIn: opened?.bargeIn === true,
    renew: opened?.renew ? () => request("wait") : undefined,
    async listen({ show, preview } = {}) {
      while (!closed) {
        const reply = await request("listen", { monitor: true, captions: Boolean(preview) })
        signal.throwIfAborted()
        if (!reply.pending) return reply.data ? Buffer.from(reply.data, "base64") : undefined
        if (reply.phase) show?.(reply.phase)
        if (preview && typeof reply.preview === "string" && reply.preview.length <= 220000) preview(Buffer.from(reply.preview, "base64"))
      }
    },
    async play(bytes, options) {
      options.signal.throwIfAborted()
      const interrupt = () => { if (!signal.aborted) void request("interrupt").catch(() => {}) }
      options.signal.addEventListener("abort", interrupt, { once: true })
      await request("play", { data: bytes.toString("base64"), interruptible: options.interruptible === true }).finally(() => options.signal.removeEventListener("abort", interrupt))
    },
  }
}
