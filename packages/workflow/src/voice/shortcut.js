// The recording device owns key down and release. Start capture there before
// waiting for the model registry, a new chat or a gateway round trip. Until
// the chat has attached, keep only the newest caption window in memory.
export async function waitForSpeech(audio, signal, captions, status) {
  const started = Promise.withResolvers()
  let phase
  let latest
  let listener
  let opening
  const result = audio.listen({
    signal, manual: true,
    show(value) {
      if (signal.aborted) return
      if (value === "Hold right Option to talk" || value === "Release right Option, then hold again") {
        status(value)
        return
      }
      phase = value
      started.resolve()
      if (listener) listener.show(value)
      else opening?.(value)
    },
    preview: captions && audio.captions !== false ? bytes => {
      if (signal.aborted) return
      if (listener) listener.preview?.(bytes)
      else latest = bytes
    } : undefined,
  })
  result.then(() => started.resolve(), started.reject)
  await started.promise
  signal.throwIfAborted()
  return {
    ...audio,
    opening(show) {
      opening = show
      if (phase) show(phase)
    },
    listen(options) {
      if (listener) return audio.listen(options)
      opening = undefined
      listener = options
      if (phase) listener.show(phase)
      if (latest) listener.preview?.(latest)
      latest = undefined
      return result
    },
  }
}
