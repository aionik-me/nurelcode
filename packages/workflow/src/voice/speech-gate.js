// Runs in both the terminal and the embedded phone client. Levels are RMS
// fractions of full scale. Count samples, since browser block sizes vary.
export function speechGate(rate, attack = 0.06, interrupting = false, aligned, localTrial = false) {
  const candidate = []
  let gap = 0
  let floor = 0
  let peak = 0
  let minimum = 1
  let loud = 0
  let quiet = 0
  let voiced = 0
  let low = Infinity
  let high = 0
  let started = false
  let reference = 0
  let duration = 0
  let phrase = 0
  let afterPlayback
  let tracked = false
  let continued = 0
  const tail = []
  // A typing burst can stay loud across frames. Look for repeated cycles
  // within a voiced sound before opening the gate. Sample at about 8 kHz
  // and skip this work entirely during silence.
  function periodic(frame, mean) {
    const step = Math.max(1, Math.round(rate / 8000))
    // A ringing key, fan or alert can have a changing envelope and a pitch.
    // A single tone still predicts its neighbours almost exactly. Compare
    // their sum with the centre sample, independent of volume and pitch.
    let power = 0
    let adjacent = 0
    let cross = 0
    let changes = 0
    for (let i = step; i + step < frame.length; i += step) {
      const centre = frame[i] - mean
      const neighbours = frame[i - step] + frame[i + step] - 2 * mean
      power += centre * centre
      adjacent += neighbours * neighbours
      cross += centre * neighbours
      changes += (frame[i] - frame[i - step]) ** 2
    }
    if (power <= 0 || changes < 0.012 * power || changes > 2.4 * power
      || adjacent - cross * cross / power < 0.001 * power) return false
    const end = Math.min(rate / 75, frame.length * 0.65)
    for (let lag = Math.ceil(rate / 450); lag <= end; lag += step) {
      let dot = 0
      let energy = 0
      for (let i = lag; i < frame.length; i += step) {
        const a = frame[i] - mean
        const b = frame[i - lag] - mean
        dot += a * b
        energy += a * a + b * b
      }
      if (2 * dot > 0.5 * energy) {
        // A multi-tone chime can fade without changing its spectral balance.
        const slope = changes / power
        low = Math.min(low, slope)
        high = Math.max(high, slope)
        return true
      }
    }
    return false
  }
  return {
    get started() { return started },
    get quiet() { return quiet },
    // Stopping audio is reversible. Sending a turn needs fresh speech
    // after the player exits, beyond the speaker/mic echo tail.
    playbackStopped() {
      afterPlayback = 0
      continued = 0
    },
    get confirmed() { return afterPlayback === undefined || continued >= rate * (tracked ? 0.08 : 0.12) },
    push(level, samples, frame, mean = 0) {
      // Browser buffers can span several syllables. Use the same short
      // analysis windows as the terminal, retaining the original audio.
      if (frame && samples > rate * 0.03) {
        const count = Math.round(samples / (rate * 0.02))
        for (let i = 0; i < count; i++) {
          const slice = frame.subarray(Math.floor(i * samples / count), Math.floor((i + 1) * samples / count))
          let total = 0
          let energy = 0
          for (const sample of slice) {
            total += sample
            energy += sample * sample
          }
          const average = total / slice.length
          if (this.push(Math.sqrt(Math.max(0, energy / slice.length - average ** 2)), slice.length, slice, average)) return true
        }
        return false
      }
      if (!started) {
        const audible = level > Math.max(localTrial ? 0.0025 : 0.007, floor * 2.4)
        // During playback a single vowel can be speaker bleed. Require a
        // sustained phrase, allowing small gaps between syllables. Only use
        // the most recent 600 ms so unrelated noises cannot add up.
        if (interrupting) {
          const speech = audible && (!frame || periodic(frame, mean))
          gap = speech ? 0 : gap + samples
          if (gap >= 0.16 * rate) {
            low = Infinity
            high = 0
            candidate.length = 0
            loud = voiced = 0
          }
          if (!speech && !candidate.length) {
            if (!audible) floor += (level - floor) * Math.min(1, samples / (rate * 0.35))
            return false
          }
          candidate.push({ samples, level: speech ? level : 0 })
          loud += samples
          if (speech) voiced += samples
          while (loud - candidate[0].samples >= 0.6 * rate) {
            const first = candidate.shift()
            loud -= first.samples
            if (first.level) voiced -= first.samples
          }
          tracked = aligned?.() === true
          if (!speech || frame && high < low * 1.16 || loud < (tracked ? 0.24 : 0.46) * rate || voiced < (tracked ? 0.15 : 0.22) * rate) return false
          const levels = candidate.map(item => item.level).filter(Boolean)
          peak = Math.max(...levels)
          if (peak < Math.min(...levels) * (peak < 0.035 ? 1.8 : 1.3)) return false
          started = true
          phrase = voiced
          return false
        }
        if (!audible) {
          floor += (level - floor) * Math.min(1, samples / (rate * 0.35))
          loud = 0
          voiced = 0
          peak = 0
          minimum = 1
          low = Infinity
          high = 0
          return false
        }
        if (level < peak * 0.2) {
          peak = 0
          minimum = 1
          low = Infinity
          high = 0
          loud = 0
          voiced = 0
        }
        const speech = !frame || periodic(frame, mean)
        gap = speech ? 0 : gap + samples
        if (gap > rate * 0.06) {
          voiced = 0
          low = Infinity
          high = 0
        }
        if (speech) voiced += samples
        peak = Math.max(peak, level)
        loud += samples
        // Some recorders start with zeros before a fan or hum fades in.
        // Learn sustained, nearly level background even after initial silence.
        minimum = Math.min(minimum, level)
        // A loud steady tone is periodic too. Never treat volume alone
        // as proof of speech, even when monitoring a playing reply.
        if (peak < minimum * (peak < 0.035 ? 1.8 : 1.3)) {
          if (loud >= 0.16 * rate) floor = (minimum + peak) / 2
          return false
        }
        started = speech && (!frame || high >= low * 1.16) && loud >= attack * rate && voiced >= 0.08 * rate
        if (started) phrase = loud
        return false
      }
      // A lower release threshold keeps soft syllables. As the room changes,
      // allow background louder than the original floor after a strong phrase.
      const threshold = Math.max(localTrial ? 0.0015 : 0.004, floor * 1.45, Math.min(0.007, peak * 0.08))
      const pause = phrase >= 0.55 * rate ? 1.1 : 0.8
      // Automatic gain can bring the room above the original threshold
      // during a pause. Look for a sustained drop to a stable level, allowing
      // occasional clicks. Never end a steady loud signal on elapsed time.
      reference = Math.max(reference * Math.exp(-samples / (rate * 3)), Math.min(peak, level))
      tail.push({ level, samples })
      duration += samples
      while (duration - tail[0].samples >= rate * 1.25) duration -= tail.shift().samples
      if (duration >= rate * 1.25 && level < reference * 0.55 && quiet < rate * 0.3) {
        const levels = tail.map(frame => frame.level).sort((a, b) => a - b)
        const middle = levels[Math.floor(levels.length / 2)]
        const lower = levels[Math.floor(levels.length * 0.1)]
        const upper = levels[Math.floor(levels.length * 0.75)]
        if (upper < reference * 0.55 && upper <= Math.max(threshold, lower * 1.6)
          && level <= Math.max(threshold, middle * 1.6)) {
          quiet = Math.floor(rate * 0.6)
          return true
        }
      }
      if (afterPlayback !== undefined) afterPlayback += samples
      if (level > threshold && (!frame || periodic(frame, mean))) {
        // A fading loudspeaker can remain periodic after a pause. Require
        // new voiced frames above the echo tail before dropping the reply.
        if (afterPlayback > rate * (tracked ? 0.08 : 0.14) && level > Math.min(0.025, peak * 0.18)) continued += samples
        phrase += samples
        loud += samples
        if (loud >= 0.04 * rate) {
          quiet = 0
          peak = Math.max(level, peak * Math.exp(-samples / rate))
        }
        return false
      }
      // Count a short click inside the pause, including it in the tail trim.
      if (quiet) quiet += loud
      loud = 0
      quiet += samples
      return quiet >= Math.round(rate * pause)
    },
  }
}
