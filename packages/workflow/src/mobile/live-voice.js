// Embedded alongside voiceControls. Microphone samples stay local until speech
// and its trailing silence form a turn. Compare the mic with the decoded reply
// even when the browser also provides echo cancellation.
export function liveVoice(window, host, speechGate, echoCanceller, echoPeak) {
  const rate = 16000
  const audioContext = () => window.AudioContext ?? window.webkitAudioContext
  const available = Boolean(window.isSecureContext && audioContext() && window.navigator.mediaDevices?.getUserMedia)
  let conversation

  // Preserve the fractional sample position across browser blocks. The decoded
  // reply and microphone share the AudioContext clock, typically 44.1 or 48 kHz.
  function resampler(sourceRate) {
    const step = sourceRate / rate
    let position = 0
    let previous = 0
    return samples => {
      if (sourceRate === rate) return samples
      const output = new Float32Array(Math.ceil((samples.length - position) / step))
      let count = 0
      while (position <= samples.length - 1) {
        const index = Math.floor(position)
        const first = samples[index] ?? previous
        output[count++] = first + ((samples[index + 1] ?? first) - first) * (position - index)
        position += step
      }
      position -= samples.length
      previous = samples.at(-1)
      return output.subarray(0, count)
    }
  }

  function interrupt() {
    const playing = conversation?.playing
    if (!playing) return
    conversation.playing = undefined
    window.clearTimeout(playing.timer)
    if (playing.monitoring) conversation.processor.onaudioprocess = null
    if (playing.source) {
      playing.source.onended = null
      playing.source.stop()
      playing.source.disconnect()
      playing.source = undefined
    }
  }

  function stop() {
    const current = conversation
    interrupt()
    conversation = undefined
    if (!current) return
    window.clearTimeout(current.timer)
    if (current.processor) {
      current.processor.onaudioprocess = null
      current.processor.disconnect()
    }
    current.stream?.getTracks().forEach((track) => track.stop())
    void current.context?.close().catch(() => {})
  }

  function listen(delay = 0, playing) {
    const current = conversation
    if (!current) return
    if (delay) {
      current.timer = window.setTimeout(() => listen(), delay)
      return
    }
    if (!host.ready()) return host.pause("Live conversation paused. Start again when Main is ready.")
    const resample = resampler(current.context.sampleRate)
    const before = []
    const speech = []
    const lead = Math.ceil((playing ? 0.85 : 0.35) * current.context.sampleRate / current.processor.bufferSize)
    const maximum = 25 * rate
    let frames = 0
    const gate = speechGate(rate, 0.1, Boolean(playing))
    host.message(playing ? "Speaking · Talk to interrupt" : host.autoSend() ? "Listening · Auto-send on" : "Listening · Draft only")
    const detected = () => host.message(host.autoSend() ? "Speech detected · Pause to send." : "Speech detected · Pause to add to draft.")
    current.processor.onaudioprocess = (event) => {
      if (current !== conversation || !host.ready()) return
      const samples = resample(event.inputBuffer.getChannelData(0))
      const input = current.clean?.(samples) ?? samples
      const n = input.length
      // Remove DC offset before measuring signal energy.
      let sum = 0
      let energy = 0
      for (const sample of input) {
        sum += sample
        energy += sample * sample
      }
      const started = gate.started
      const ended = gate.push(Math.sqrt(Math.max(0, energy / n - (sum / n) ** 2)), n, input, sum / n)
      if (!started) {
        before.push(Float32Array.from(input))
        if (before.length > lead) before.shift()
        if (!gate.started) return
        if (playing) {
          if (current.playing !== playing) return
          // The microphone may still hear the speaker with browser AEC.
          // Preserve the decoded reply until fresh speech confirms a cut-in.
          playing.pause()
          gate.playbackStopped()
          playing.timer = window.setTimeout(() => {
            if (current !== conversation || current.playing !== playing) return
            playing.resume()
            listen(0, playing)
          }, 550)
        }
        speech.push(...before)
        frames = speech.reduce((count, block) => count + block.length, 0)
        if (!playing) detected()
        return
      }
      if (playing && !playing.source && current.playing === playing && gate.confirmed) {
        playing.monitoring = false
        interrupt()
        playing.cutIn()
        detected()
      }
      speech.push(Float32Array.from(input))
      frames += n
      if (!ended && frames < maximum) return
      if (!gate.confirmed) return
      if (!ended) return host.pause("Live conversation paused. Try a shorter spoken turn.")
      current.processor.onaudioprocess = null

      const bytes = new ArrayBuffer(44 + frames * 2)
      const wav = new DataView(bytes)
      wav.setUint32(0, 0x52494646) // RIFF
      wav.setUint32(4, bytes.byteLength - 8, true)
      wav.setUint32(8, 0x57415645) // WAVE
      wav.setUint32(12, 0x666d7420) // fmt
      wav.setUint32(16, 16, true)
      wav.setUint16(20, 1, true) // PCM
      wav.setUint16(22, 1, true)
      wav.setUint32(24, rate, true)
      wav.setUint32(28, rate * 2, true)
      wav.setUint16(32, 2, true)
      wav.setUint16(34, 16, true)
      wav.setUint32(36, 0x64617461) // data
      wav.setUint32(40, frames * 2, true)
      let offset = 44
      for (const block of speech) for (const sample of block) {
        wav.setInt16(offset, Math.round(Math.max(-1, Math.min(1, sample)) * 32767), true)
        offset += 2
      }
      void host.capture(new window.Blob([bytes], { type: "audio/wav" }))
    }
  }

  return {
    available, interrupt, listen, stop,
    get running() { return Boolean(conversation) },
    async play(audio, done, cutIn) {
      const current = conversation
      if (!current) return
      interrupt()
      const playing = {}
      current.playing = playing
      // The context was unlocked on Start. Reuse it to avoid a new media
      // element asking for a playback gesture for every reply on a phone.
      if (current.context.state !== "running") await current.context.resume()
      const buffer = await current.context.decodeAudioData(await audio.arrayBuffer())
      if (conversation !== current || current.playing !== playing) return
      let offset = 0
      let started
      playing.pause = () => {
        offset += Math.max(0, current.context.currentTime - started)
        playing.source.onended = null
        playing.source.stop()
        playing.source.disconnect()
        playing.source = undefined
      }
      playing.resume = () => {
        const echo = echoCanceller(echoPeak)
        const resample = resampler(buffer.sampleRate)
        const reference = buffer.getChannelData(0)
        let position = Math.round(offset * buffer.sampleRate)
        let tail = 0
        current.clean = samples => {
          // Only feed audio the player has reached. Keep the learned filter
          // for delayed reflections after a cut, skip or natural ending.
          if (playing.source && position < reference.length) {
            const end = position + current.processor.bufferSize
            echo.add(resample(reference.subarray(position, end)))
            position = end
          } else if ((tail += samples.length) > 1.5 * rate) {
            current.clean = undefined
            return samples
          }
          const output = new Float32Array(samples.length)
          for (let i = 0; i < samples.length; i += 640) output.set(echo.clean(samples.subarray(i, i + 640)), i)
          return output
        }
        const source = current.context.createBufferSource()
        source.buffer = buffer
        source.connect(current.context.destination)
        source.onended = () => {
          if (conversation !== current || current.playing !== playing || playing.source !== source) return
          playing.source = undefined
          interrupt()
          source.disconnect()
          done()
        }
        started = current.context.currentTime
        source.start(0, offset)
        playing.source = source
      }
      playing.resume()
      playing.monitoring = true
      playing.cutIn = cutIn
      listen(0, playing)
    },
    async start() {
      if (!available || conversation || !host.ready()) return
      const current = {}
      conversation = current
      host.message("Waiting for microphone permission…")
      try {
        const AudioContext = audioContext()
        current.context = new AudioContext()
        await current.context.resume()
        if (conversation !== current) return
        const stream = await window.navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
        if (conversation !== current) return stream.getTracks().forEach((track) => track.stop())
        current.stream = stream
        stream.getAudioTracks().forEach((track) => {
          track.enabled = true
          track.onended = () => {
            if (conversation === current) host.pause("Live conversation paused. The microphone disconnected.")
          }
        })
        const source = current.context.createMediaStreamSource(stream)
        current.processor = current.context.createScriptProcessor(2048, 1, 1)
        // The processor writes silence, even though its input is the microphone.
        source.connect(current.processor)
        current.processor.connect(current.context.destination)
        listen()
      } catch (error) {
        if (conversation === current) host.pause(error.name === "NotAllowedError"
          ? "Microphone blocked. Allow Microphone in this site’s settings and your browser’s device permissions, then tap the mic again."
          : "No microphone available. Check your input device and retry.")
      }
    },
  }
}
