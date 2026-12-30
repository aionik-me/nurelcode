// Compare 5 ms RMS envelopes rather than absolute volume. Stream generation
// can run ahead of the speaker and devices add different playback delays.
// The separate waveform reference is mono, bounded to one reply and never saved.
function envelope(rate, stride) {
  const levels = []
  let pending = Buffer.alloc(0)
  const width = Math.round(rate / 200) * stride
  return {
    levels,
    add(chunk) {
      const bytes = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      const end = bytes.length - bytes.length % width
      for (let pos = 0; pos < end && levels.length < 24100; pos += width) {
        let sum = 0
        let energy = 0
        for (let i = pos; i < pos + width; i += stride) {
          const value = bytes.readInt16LE(i)
          sum += value
          energy += value * value
        }
        levels.push(Math.sqrt(Math.max(0, energy - sum * sum / (width / stride))))
      }
      pending = Buffer.from(bytes.subarray(end))
    },
  }
}

export function playbackReference(rate, stride = 2, filters = []) {
  const canceller = pcmCanceller(rate, stride, filters)
  const frequencies = spectrum(rate, stride, true)
  const source = envelope(rate, stride)
  // A delayed room reflection can blur the fine pitch envelope. Compare a
  // longer, smoothed history too, including the silence before the player starts.
  const smooth = levels => levels.slice(2).map((value, i) => levels[i] + levels[i + 1] + value)
  const blurred = Array(80).fill(0)
  return {
    add(chunk) {
      canceller.add(chunk)
      source.add(chunk)
      frequencies.add(chunk)
    },
    clean: canceller.clean,
    get aligned() { return canceller.aligned },
    async *stream(chunks) {
      for await (const chunk of chunks) {
        this.add(chunk)
        yield chunk
      }
    },
    matches(frames, raw) {
      // Check the unfiltered mic only for a near-exact replay. A normal
      // spectral match on a mixture would veto a simultaneous second voice.
      if (raw) {
        const input = envelope(16000, 2)
        for (const frame of raw.slice(-20)) input.add(frame)
        if (correlates(source.levels, input.levels, 0.985)) return true
      }
      // A volume match alone can suppress the user when the reply is long.
      // Keep the envelope path for short or almost single-tone samples.
      if (frames.length >= 23) {
        const input = spectrum(16000, 2)
        for (const frame of frames.slice(-40)) input.add(frame)
        const match = spectralMatch(frequencies.bands, input.bands)
        if (match !== undefined) return match
      }
      const mic = envelope(16000, 2)
      for (const frame of frames.slice(-20)) mic.add(frame)
      // Short unrelated vowels often match somewhere in a long reply.
      // Use the full available history for both comparisons.
      if (correlates(source.levels, mic.levels, 0.88)) return true
      if (mic.levels.length < 48) return false
      for (let i = blurred.length - 80; i < source.levels.length; i++) {
        blurred.push(source.levels[i] + (source.levels[i - 1] ?? 0) + (source.levels[i - 2] ?? 0))
      }
      return correlates(blurred, smooth(mic.levels), 0.90)
    },
  }
}

// Mirror the two-pole high-pass filters applied downstream by the player
// and upstream by the recorder. Their phase shift otherwise looks like
// a changing echo path even on a stationary device.
function highpass(rate, frequency) {
  const angle = 2 * Math.PI * frequency / rate
  const cosine = Math.cos(angle)
  const alpha = Math.sin(angle) / Math.SQRT2
  const b = (1 + cosine) / (2 * (1 + alpha))
  const a1 = 2 * cosine / (1 + alpha)
  const a2 = (alpha - 1) / (1 + alpha)
  let first = 0
  let second = 0
  return sample => {
    const output = b * sample + first
    first = second - 2 * b * sample + a1 * output
    second = b * sample + a2 * output
    return output
  }
}

function pcmCanceller(rate, stride, filters) {
  const chain = filters.map(frequency => highpass(rate, frequency))
  const canceller = echoCanceller()
  let pending = Buffer.alloc(0)
  let previous
  let phase = 0
  return {
    add(chunk) {
      const bytes = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      const end = bytes.length - bytes.length % stride
      pending = Buffer.from(bytes.subarray(end))
      const samples = new Float32Array(Math.ceil(end / stride * 16000 / rate))
      let count = 0
      for (let i = 0; i < end; i += stride) {
        let sample = stride === 4 ? (bytes.readInt16LE(i) + bytes.readInt16LE(i + 2)) / 65536 : bytes.readInt16LE(i) / 32768
        for (const filter of chain) sample = filter(sample)
        if (previous !== undefined) {
          while (phase < 16000) {
            samples[count++] = previous + (sample - previous) * phase / 16000
            phase += rate
          }
          phase -= 16000
        }
        previous = sample
      }
      canceller.add(samples.subarray(0, count))
    },
    get aligned() { return canceller.aligned },
    clean(frame) {
      const samples = Float32Array.from({ length: frame.length / 2 }, (_, i) => frame.readInt16LE(i * 2) / 32768)
      const residual = canceller.clean(samples)
      if (residual === samples) return frame
      const output = Buffer.allocUnsafe(frame.length)
      for (let i = 0; i < residual.length; i++) {
        const value = Math.round(residual[i] * 32768)
        output.writeInt16LE(Math.max(-32768, Math.min(32767, value)), i * 2)
      }
      return output
    },
  }
}

// Both streams use normalized 16 kHz mono samples. The player can buffer an
// entire reply, so the latest bytes written say little about what is audible.
export function echoCanceller(peak = echoPeak) {
  const history = new Float32Array(1280)
  const residual = new Float32Array(history.length)
  const shifted = new Float32Array(history.length)
  let taps = new Map()
  let reference = new Float32Array(16000)
  let written = 0
  let captured = 0
  let delay
  let misses = 0
  let nextSearch = 0
  let candidate
  let aligned = 0

  function predict(output, shift = 0) {
    output.set(history)
    for (const [lag, gain] of taps) {
      const offset = captured - history.length - lag - shift
      for (let i = 0; i < output.length; i++) output[i] -= gain * (reference[offset + i] ?? 0)
    }
    let energy = 0
    for (const sample of output) energy += sample * sample
    return energy
  }

  return {
    get aligned() { return aligned > captured },
    add(samples) {
      const count = Math.min(samples.length, 120 * 16000 - written)
      if (written + count > reference.length) {
        const larger = new Float32Array(Math.max(reference.length * 2, written + count))
        larger.set(reference)
        reference = larger
      }
      reference.set(samples.subarray(0, count), written)
      written += count
    },
    clean(frame) {
      const size = frame.length
      history.copyWithin(0, size)
      history.set(frame, history.length - size)
      captured += size
      if (!written) return frame
      const start = captured - history.length
      let input = 0
      for (const sample of history) input += sample * sample
      if (input < 0.00000006 * history.length) return frame
      let error = predict(residual)
      // Once the path is stable, a separate voice can interrupt sooner.
      // Allow time to finish a phrase during simultaneous speech.
      if (captured > 16000 && error < input * 0.03) aligned = captured + 16000
      // A sudden loss of correlation can mean a stalled stream, a device
      // clock slip or a new speaker. Keep the established filter during
      // double-talk and only move it when the reference matches again.
      if (captured >= nextSearch && (delay === undefined || error > 0.7 * input)) {
        nextSearch = captured + 960
        const radius = delay === undefined || misses >= 10 ? 24000 : 16
        const match = peak(reference, written, history, start, Math.max(0, (delay ?? 0) - radius), (delay ?? 0) + radius)
        if (match && match.lag !== delay && match.score > 0.59 && (delay === undefined || match.score > 0.8)) {
          taps.clear()
          delay = match.lag
          taps.set(delay, match.gain)
          error = predict(residual)
          misses = 0
          candidate = undefined
        } else misses++
      } else if (error <= 0.7 * input) misses = 0
      if (delay === undefined) return frame
      // Independent device clocks can drift by a sample every few frames.
      // Move the whole room response together when a neighbouring alignment
      // predicts the mic better. A change in gain alone cannot move the taps.
      if (error > 0.0001 * input) {
        const nearby = peak(reference, written, history, start, Math.max(0, delay - 1), delay + 1)
        if (nearby && nearby.lag !== delay && nearby.score > 0.5) {
          const shift = nearby.lag - delay
          if (predict(shifted, shift) < error * 0.9) {
            delay = nearby.lag
            taps = new Map(Array.from(taps, ([lag, gain]) => [lag + shift, gain]))
            candidate = undefined
            return shifted.slice(-size)
          }
        }
      }
      // Fit one reflected path at a time. Revisit existing taps to correct
      // their gains as other paths are learned. Uncorrelated speech stays in
      // the residual and cannot train the filter.
      // A paused or stalled player can leave unsounded PCM in the
      // reference. Never turn that prediction into speech on the mic.
      if (error > input * 1.1) return frame
      if (error < 0.0001 * input || error > 0.55 * input) {
        candidate = undefined
        return residual.slice(-size)
      }
      if (candidate?.until > captured) return residual.slice(-size)
      const match = peak(reference, written, residual, start, Math.max(0, delay - 2560), delay + 2560)
      if (match && match.score > 0.48 && (taps.size < 16 || taps.has(match.lag))) {
        // A nearby voice can briefly match one vowel in a long reply. A
        // reflection has the same delay and polarity in a fresh window.
        if (candidate?.lag !== match.lag || candidate.gain * match.gain <= 0) {
          candidate = { ...match, until: captured + history.length }
          return residual.slice(-size)
        }
        candidate = undefined
        taps.set(match.lag, (taps.get(match.lag) ?? 0) + match.gain)
        for (let i = 0; i < residual.length; i++) residual[i] -= match.gain * (reference[start + i - match.lag] ?? 0)
      } else candidate = undefined
      return residual.slice(-size)
    },
  }
}

// Compare first differences to avoid mistaking a shared pitch for a shared
// waveform. Sample every eighth point to find a candidate, then verify the
// whole window before subtracting any audio.
export function echoPeak(reference, written, input, start, low, high) {
  let power = 0
  for (let i = 1; i < input.length; i += 8) power += (input[i] - input[i - 1]) ** 2
  if (!power) return
  let best = 0
  let lag
  for (let offset = Math.max(low, start - written + 1); offset <= Math.min(high, start + input.length - 1); offset++) {
    let dot = 0
    let energy = 0
    const base = start - offset
    for (let i = Math.max(1, 1 + 8 * Math.ceil(-base / 8)); i < input.length && base + i < written; i += 8) {
      const x = reference[base + i] - (reference[base + i - 1] ?? 0)
      dot += x * (input[i] - input[i - 1])
      energy += x * x
    }
    if (energy && dot * dot > best * energy) {
      best = dot * dot / energy
      lag = offset
    }
  }
  if (best < 0.12 * power) return
  let dot = 0
  let energy = 0
  let total = 0
  for (let i = 0; i < input.length; i++) {
    const x = reference[start + i - lag] ?? 0
    dot += x * input[i]
    energy += x * x
    total += input[i] ** 2
  }
  if (energy && total) return { lag, gain: dot / energy, score: Math.min(Math.sqrt(best / power), Math.abs(dot) / Math.sqrt(energy * total)) }
}

function correlates(levels, samples, threshold) {
  const n = samples.length
  if (n < 32 || levels.length < n) return false
  const mean = samples.reduce((a, b) => a + b, 0) / n
  const centered = samples.map(x => x - mean)
  const power = centered.reduce((a, b) => a + b * b, 0)
  if (power < 0.005 * n * mean * mean || !power) return false
  for (let start = 0; start <= levels.length - n; start++) {
    let sum = 0
    let energy = 0
    let dot = 0
    for (let j = 0; j < n; j++) {
      const x = levels[start + j]
      sum += x
      energy += x * x
      dot += centered[j] * x
    }
    const variance = energy - sum * sum / n
    if (variance > 0.005 * energy && dot > threshold * Math.sqrt(power * variance)) return true
  }
  return false
}

// Track speech harmonics over time. A room can smear the volume envelope
// while leaving the frequencies intact. Keep no more than one PCM window.
// Analyze 100–2050 Hz with Goertzel filters in 20 ms windows.
// Let predicted speaker energy decay more slowly to cover reverberation.
// Center log magnitudes across bands (gain) and across time (room response).
const bins = 40
function spectrum(rate, stride, playback = false) {
  const decay = playback ? 0.83 : 0.73
  const bands = playback ? Array(20).fill(new Float32Array(bins)) : []
  const coeff = Array.from({ length: bins }, (_, i) => 2 * Math.cos(2 * Math.PI * (i + 2) * 50 / rate))
  const size = Math.round(rate / 50)
  const window = Float64Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / size))
  const samples = new Float64Array(size)
  let pending = Buffer.alloc(0)
  const peak = new Float32Array(bins)
  return {
    bands,
    add(chunk) {
      const data = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      let offset = 0
      while (offset + size * stride <= data.length && bands.length < 6000) {
        for (let i = 0; i < size; i++) samples[i] = data.readInt16LE(offset + i * stride) * window[i]
        const row = new Float32Array(bins)
        for (let k = 0; k < bins; k++) {
          let a = 0
          let b = 0
          for (let i = 0; i < size; i++) {
            const next = samples[i] + coeff[k] * a - b
            b = a
            a = next
          }
          row[k] = Math.sqrt(Math.max(0, a * a + b * b - coeff[k] * a * b)) / size
        }
        let average = 0
        for (let k = 0; k < bins; k++) {
          peak[k] = Math.max(row[k], peak[k] * decay)
          row[k] = Math.log1p(peak[k] / 10)
          average += row[k] / bins
        }
        for (let k = 0; k < bins; k++) row[k] -= average
        bands.push(row)
        offset += size * stride
      }
      pending = bands.length < 6000 ? Buffer.from(data.subarray(offset)) : Buffer.alloc(0)
    },
  }
}

function spectralMatch(source, mic) {
  // Shared leading silence is not evidence that the same voice followed.
  while (mic.length && mic[0].every(value => Math.abs(value) < 0.25)) mic.shift()
  if (mic.length < 20) return undefined
  const n = mic.length
  const mean = new Float64Array(bins)
  for (const row of mic) for (let j = 0; j < bins; j++) mean[j] += row[j] / n
  let power = 0
  let energy = 0
  for (const row of mic) for (let j = 0; j < bins; j++) {
    energy += row[j] ** 2
    row[j] -= mean[j]
    power += row[j] ** 2
  }
  if (power < energy * 0.08 || !power) return undefined
  const sums = new Float64Array(bins)
  let total = 0
  for (let i = 0; i < source.length; i++) {
    for (let j = 0; j < bins; j++) {
      const x = source[i][j]
      const y = i < n ? 0 : source[i - n][j]
      total += x * x - y * y
      sums[j] += x - y
    }
    if (i < n - 1) continue
    let variance = total
    for (let j = 0; j < bins; j++) variance -= sums[j] ** 2 / n
    if (total <= 0 || variance < total * 0.01) continue
    let dot = 0
    for (let k = 0; k < n; k++) {
      const row = source[i - n + 1 + k]
      for (let j = 0; j < bins; j++) dot += row[j] * mic[k][j]
    }
    if (dot > 0.65 * Math.sqrt(variance * power)) return true
  }
  return false
}
