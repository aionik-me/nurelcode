// Byte-preserving observers share one bounded SSE line splitter. A null marker
// means an oversized line; discard its tail until its separator, never treating
// a suffix as an independent event. CR, LF and fragmented CRLF are equivalent.
export function sseLines(limit = 64 * 1024) {
  const decoder = new TextDecoder()
  const state = { pending: "", skipLF: false, discard: false }
  return function* (chunk) {
    for (let offset = 0; offset < chunk.byteLength; offset += 16384) {
      const decoded = decoder.decode(chunk.subarray(offset, offset + 16384), { stream: true })
      if (!decoded.length) continue
      const text = state.skipLF && decoded.startsWith("\n") ? decoded.slice(1) : decoded
      state.skipLF = decoded.endsWith("\r")
      const lines = (state.pending + text).split(/\r\n|\r|\n/)
      state.pending = lines.pop()
      for (const line of lines) {
        if (!state.discard) yield line.length > limit ? null : line
        state.discard = false
      }
      if (state.pending.length > limit) {
        state.pending = ""
        state.discard = true
        yield null
      }
    }
  }
}
