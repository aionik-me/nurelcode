// Compare 5 ms RMS envelopes rather than absolute volume. Stream generation
// can run ahead of the speaker and devices add different playback delays.
// Keep only the bounded envelope, never a second copy of the entire reply.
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
  const source = envelope(rate, stride)
  // A delayed room reflection can blur the fine pitch envelope. Compare a
  // longer, smoothed history too, including the silence before the player starts.
  const smooth = levels => levels.slice(2).map((value, i) => levels[i] + levels[i + 1] + value)
  const blurred = Array(80).fill(0)
  return {
    add: source.add,
    async *stream(chunks) {
      for await (const chunk of chunks) {
        source.add(chunk)
        yield chunk
      }
    },
    matches(frames) {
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
