// Permission belongs to this Mac and this socket. No remote command chooses
// a device, recording path, executable or the words in the consent dialog.
export function companionAudio({ open, pressed, destination }) {
  let active
  const shortcuts = new WeakMap()
  const close = (session) => {
    if (!active || active.session !== session) return
    const current = active
    active = undefined
    clearTimeout(current.timer)
    current.life.abort()
    current.audio?.close?.()
  }
  const owner = (message, session) => {
    if (!active || active.session !== session || active.id !== message.talkID) throw new Error("This voice session is closed.")
    return active
  }
  const use = async (message, session, work, playback = false) => {
    const current = owner(message, session)
    // A held-key watcher can overlap output, never another capture.
    const lane = playback && current.interruptHold ? "playback" : "job"
    if (!current.audio || current[lane]) throw new Error("The audio device is busy.")
    clearTimeout(current.timer)
    const job = new AbortController()
    current[lane] = job
    try {
      const signal = AbortSignal.any([job.signal, current.life.signal])
      const reply = await work(current.audio, signal)
      signal.throwIfAborted()
      return reply
    } finally {
      current[lane] = undefined
      if (current === active && !current.job && !current.playback) {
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
        if (active?.replyOnly && active.session === session) close(session)
        if (active) throw new Error("Finish the current conversation on this Mac first.")
        const current = { session, id: message.talkID, life: new AbortController() }
        active = current
        try {
          const advisor = message.advisor === true
          if (advisor && (message.hold || message.keepManual || !message.captureOnly)) throw new Error("Invalid Advisor session.")
          const approvedHold = message.hold === true && shortcuts.get(session) === (message.keepManual === true)
          if (!approvedHold) await pressed("Start Talk from the active SSH terminal.")
          current.life.signal.throwIfAborted()
          const audio = await open({ signal: current.life.signal, confirm: true, destination, ...(advisor && { advisor }), ...(message.keepManual === true && { keepManual: true }), ...(message.hold === true && { hold: true, approvedHold }), captureOnly: message.captureOnly === true })
          if (active !== current) {
            audio.close()
            throw new Error("Talk was cancelled.")
          }
          if (message.hold === true) shortcuts.set(session, message.keepManual === true)
          current.audio = audio
          current.interruptHold = message.hold === true && audio.interruptHold === true
          current.timer = setTimeout(() => close(session), 35000)
          current.timer.unref?.()
          return { renew: true, manual: true, ...(audio.advisor && { advisor: true }), ...(audio.warm && { warm: true }), ...(current.interruptHold && { interruptHold: true }), hold: message.hold === true, bargeIn: audio.bargeIn === true, ...(!advisor && message.captureOnly && audio.draftPlayer && { draftReply: true }) }
        } catch (error) {
          if (active === current) close(session)
          throw error
        }
      },
      // Keep one recorder open across bounded SSH requests. Only the owning
      // client can renew it. Both ends must allow in-progress captions.
      "talk.listen": (message, session) => use(message, session, async (audio, signal) => {
        const current = owner(message, session)
        if (current.replyOnly) throw new Error("The microphone is closed.")
        const manual = message.manual === true
        if (audio.advisor && (manual || !message.monitor)) throw new Error("Advisor requires a monitored session.")
        if (audio.warm && !manual) throw new Error("This session requires push-to-talk.")
        if (current.capture && current.capture.manual !== manual) throw new Error("Finish listening before changing modes.")
        if (!message.monitor) {
          if (manual || current.capture) throw new Error("This recording requires a monitored connection.")
          current.manual = false
          return { data: (await audio.listen({ signal: AbortSignal.any([signal, AbortSignal.timeout(55000)]) }))?.toString("base64") }
        }
        current.manual = manual
        const capture = current.capture ??= { manual, update: Promise.withResolvers() }
        if (!capture.result) {
          const show = (phase, finish) => {
            capture.phase = phase
            if (manual && typeof finish === "function") capture.finish = finish
            capture.update.resolve()
          }
          const preview = message.captions === true && audio.captions === true ? bytes => {
            capture.preview = bytes.toString("base64")
            capture.update.resolve()
          } : undefined
          capture.result = audio.listen({ signal: current.life.signal, show, preview, ...(manual && { manual: true }) }).then(
            (bytes) => {
              capture.done = true
              if (bytes?.draftOnly && !message.draftRecovery) {
                capture.error = new Error("Manual recording interrupted. Update NurelCode on both machines for draft recovery.")
                return
              }
              capture.dropped = bytes?.dropped
              capture.draftOnly = bytes?.draftOnly
              capture.data = (bytes?.bytes ?? bytes)?.toString("base64")
            },
            (error) => { capture.error = error },
          ).then(() => capture.update.resolve())
        }
        const heartbeat = setTimeout(() => capture.update.resolve(), 20000)
        await capture.update.promise
        clearTimeout(heartbeat)
        if (capture.done || capture.error) {
          current.capture = undefined
          if (capture.error) throw capture.error
          if (!manual && !audio.advisor && audio.releaseMic) await audio.pause?.()
          return { data: capture.data, ...(capture.dropped && { dropped: true }), ...(capture.draftOnly && { draftOnly: capture.draftOnly }) }
        }
        capture.update = Promise.withResolvers()
        const preview = capture.preview
        capture.preview = undefined
        return { pending: true, phase: capture.phase, ...(capture.finish && { canFinish: true }), ...(preview && { preview }) }
      }),
      // The next listen request may already be waiting for this very turn
      // to end. Finish the owned capture directly, outside the device queue.
      "talk.finish": async (message, session) => {
        const capture = owner(message, session).capture
        if (!capture?.manual || !capture.finish || capture.done || capture.error) throw new Error("No manual recording to finish.")
        const finish = capture.finish
        capture.finish = undefined
        await finish()
        return {}
      },
      "talk.wait": (message, session) => use(message, session, async () => {
        if (owner(message, session).capture) throw new Error("Finish listening before waiting.")
        return {}
      }),
      "talk.play": (message, session) => use(message, session, async (audio, signal) => {
        if (audio.advisor) throw new Error("Advisor has no playback permission.")
        if (typeof message.data !== "string" || message.data.length > 24 * 1024 * 1024) throw new Error("Invalid voice playback.")
        const bytes = Buffer.from(message.data, "base64")
        const { validWav } = await import("../voice-connect.js")
        if (!validWav(bytes)) throw new Error("Invalid voice playback.")
        signal.throwIfAborted()
        const current = owner(message, session)
        try {
          await audio.play(bytes, { signal, interruptible: !current.manual && message.interruptible === true })
          return {}
        } finally {
          // Consume the one-shot grant even if the player fails.
          if (current.replyOnly && active === current) {
            clearTimeout(current.timer)
            active = undefined
          }
        }
      }, true),
      "talk.interrupt": (message, session) => {
        const current = owner(message, session)
        if (current.interruptHold) current.playback?.abort()
        else current.job?.abort()
        return {}
      },
      "talk.close": (message, session) => {
        const current = owner(message, session)
        const player = message.draftReply && !current.audio?.advisor && current.audio?.draftPlayer
        close(session)
        // One reply on the same approved socket. Release the microphone and
        // its lock now, including a pending listen. No recording can resume.
        if (player) {
          const timer = setTimeout(() => close(session), 300000)
          timer.unref?.()
          active = { id: current.id, session, life: new AbortController(), audio: player, replyOnly: true, timer }
        }
        return {}
      },
    },
  }
}

export async function remoteAudio(link, talkID, signal, { captureOnly = false, hold = false, keepManual = false, advisor = false } = {}) {
  const request = (op, data) => link.request("talk." + op, { talkID, ...data }, { timeout: 65000 })
  let closed = false
  let draftReply = false
  const close = () => {
    if (closed) return
    closed = true
    signal.removeEventListener("abort", close)
    void request("close", { draftReply }).catch(() => {})
  }
  signal.throwIfAborted()
  signal.addEventListener("abort", close, { once: true })
  const opened = await request("open", { captureOnly, ...(advisor && { advisor }), ...(keepManual && { keepManual }), ...(hold && { hold }) }).catch((error) => { close(); throw error })
  signal.throwIfAborted()
  if (advisor && !opened?.advisor) {
    close()
    throw new Error("Update the Mac companion to use Advisor over SSH.")
  }
  return {
    close,
    warm: keepManual && opened?.warm === true,
    interruptHold: hold && opened?.interruptHold === true,
    bargeIn: opened?.bargeIn === true,
    draftPlayer: opened?.draftReply && {
      arm() { draftReply = true },
      play, renew: () => request("wait"),
      close() {
        draftReply = false
        if (closed) void request("close").catch(() => {})
      },
    },
    renew: opened?.renew && !opened.interruptHold ? () => request("wait") : undefined,
    async listen({ show, preview, manual = false } = {}) {
      if (manual && opened?.manual !== true || hold && !opened?.hold) {
        close()
        throw new Error("Update NurelCode on your Mac to use manual recording over SSH.")
      }
      const failed = manual && Promise.withResolvers()
      let active = true
      const finish = () => {
        if (!active || closed) return
        active = false
        void request("finish").catch(error => {
          failed.reject(error)
          close()
        })
      }
      try {
        while (!closed) {
          const listening = request("listen", { monitor: true, captions: Boolean(preview), ...(manual && { manual: true, draftRecovery: true }) })
          const reply = await (manual ? Promise.race([listening, failed.promise]) : listening)
          signal.throwIfAborted()
          if (!reply.pending) {
            const bytes = reply.data ? Buffer.from(reply.data, "base64") : undefined
            if (advisor && reply.dropped) return { bytes, dropped: true }
            return reply.draftOnly ? { bytes, draftOnly: reply.draftOnly } : bytes
          }
          if (reply.phase) show?.(reply.phase, manual && reply.canFinish ? finish : undefined)
          if (preview && typeof reply.preview === "string" && reply.preview.length <= 220000) preview(Buffer.from(reply.preview, "base64"))
        }
      } finally {
        active = false
      }
    },
    play,
  }

  async function play(bytes, options) {
    options.signal.throwIfAborted()
    const interrupt = () => { if (!signal.aborted || draftReply) void request("interrupt").catch(() => {}) }
    options.signal.addEventListener("abort", interrupt, { once: true })
    await request("play", { data: bytes.toString("base64"), interruptible: options.interruptible === true }).finally(() => options.signal.removeEventListener("abort", interrupt))
  }
}
