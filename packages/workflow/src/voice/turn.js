// Shared by terminal Talk and the embedded live phone client. Only completed
// voice turns establish a writing system. Never use a draft or UI locale.
export function voiceTurns() {
  const scripts = [
    /\p{Script=Latin}/u, /\p{Script=Cyrillic}/u, /\p{Script=Greek}/u,
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u,
    /\p{Script=Hangul}/u, /\p{Script=Arabic}/u, /\p{Script=Hebrew}/u,
    /\p{Script=Devanagari}/u, /\p{Script=Tamil}/u, /\p{Script=Thai}/u,
  ]
  const words = text => text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu) ?? []
  let previous
  let playback = ""
  return {
    speaking(text) {
      playback = " " + words(text).join(" ") + " "
    },
    accepts(text, preview = false) {
      const tokens = words(text)
      const line = tokens.join(" ")
      if (!/[\p{L}\p{N}]/u.test(line) || /[\uFFFD\p{Co}\p{Cs}]/u.test(text)) return false
      if (/^(?:[a-z]|blank audio|silence|no speech|background noise|inaudible|music playing|no audio)$/.test(line)
        || /^(?:keyboard (?:clicks|typing)|mouse clicks?|background (?:sounds?|music)|no speech detected)$/.test(line)
        || /^\s*(?:[\[（(][^\]）)\n]{1,80}[\]）)][.!?]?\s*)+$/u.test(text)
        || tokens.length >= 5 && new Set(tokens).size === 1) return false
      // Echoes often contain only the final few words of the spoken reply.
      if (playback === " " + line + " " || tokens.length >= 3 && playback.includes(" " + line + " ")
        || tokens.length === 2 && playback.endsWith(" " + line + " ")) return false
      const letters = line.replace(/[^\p{L}]/gu, "")
      if (letters && previous && !previous.test(letters)) return false
      if (!preview && !previous && letters.length >= 2) previous = scripts.find(script => script.test(letters))
      return true
    },
  }
}
