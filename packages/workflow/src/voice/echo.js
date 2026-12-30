// Compare 5 ms RMS envelopes rather than absolute volume. Stream generation
// can run ahead of the speaker and devices add different playback delays.
// Keep only bounded acoustic features, never a second copy of the entire reply.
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

export function playbackReference(rate, stride = 2) {
  const frequencies = spectrum(rate, stride, true)
  const source = envelope(rate, stride)
  // A delayed room reflection can blur the fine pitch envelope. Compare a
  // longer, smoothed history too, including the silence before the player starts.
  const smooth = levels => levels.slice(2).map((value, i) => levels[i] + levels[i + 1] + value)
  const blurred = Array(80).fill(0)
  return {
    add(chunk) {
      source.add(chunk)
      frequencies.add(chunk)
    },
    async *stream(chunks) {
      for await (const chunk of chunks) {
        this.add(chunk)
        yield chunk
      }
    },
    matches(frames) {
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
