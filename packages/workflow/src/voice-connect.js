import { setTimeout as delay } from "node:timers/promises"
import { currentKey } from "./keys.js"
import { documentKey, gatewayRetryAfter, gatewayRoot, shareDiscovery } from "./nurel-connect.js"
import { projectHeaders, validScope } from "./project-scope.js"
import { timedFetch } from "./timeout-signal.js"

const recordings = { "audio/webm": "webm", "audio/mp4": "mp4", "audio/ogg": "ogg", "audio/wav": "wav", "audio/mpeg": "mp3", "audio/aac": "aac", "audio/flac": "flac" }
const positive = (value) => Number.isSafeInteger(value) && value > 0
const available = (entry) => entry && entry.available !== false && entry.enabled !== false && entry.offered !== false
  && !["unavailable", "offline", "disabled"].includes(entry.status ?? entry.state)

// Only the voice UI asks for these capabilities. Bind it to one configured gateway,
// even when another gateway could serve a request that this one declined.
export function connectVoice(registry, { env = process.env, transport = fetch, preference } = {}) {
  const gateways = Object.entries(registry?.providers ?? {}).filter(([, provider]) => provider.kind === "nurel")
  const main = registry?.main?.split("/")[0]
  const gateway = gateways.find(([id]) => id === main) ?? (gateways.length === 1 ? gateways[0] : undefined)
  const provider = { ...gateway?.[1] }
  const url = URL.canParse(provider.baseURL) && new URL(provider.baseURL)
  const boundVoices = new Map()
  let voiceScope
  let captionOffer

  const discover = async (route, signal) => {
    signal?.throwIfAborted()
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash
      || !provider.apiKeyEnv || !validScope(env.NUREL_PROJECT_SCOPE)) return
    const key = currentKey(provider.apiKeyEnv, env)
    if (!key) return
    const scope = documentKey(provider, env)
    return shareDiscovery(transport, signal, [scope, "audio", route], async () => {
      const doc = await request(route, scope, signal).catch(() => undefined)
      signal?.throwIfAborted()
      if (route === "speech") {
        const offers = speechOffers(doc, key)
        if (offers.length) return { scope, offers }
        return
      }
      if (!validModel(doc) || doc.resident === false) return
      const capability = transcriptionOffer(doc)
      if (capability) return { scope, model: doc.model, capability }
    })
  }

  async function request(route, scope, signal, body, format, retry = true) {
    signal?.throwIfAborted()
    if (scope !== documentKey(provider, env)) throw new Error("Connect account or project changed. Reopen voice.")
    const speech = route === "speech" && body !== undefined
    const response = await timedFetch(transport, body ? 60000 : 4000, signal)(
      `${gatewayRoot(url.href)}/v1/audio/${route}${body ? "" : "/capabilities"}`, {
        method: body ? "POST" : "GET", redirect: "error", cache: "no-store", body,
        headers: {
          Authorization: `Bearer ${currentKey(provider.apiKeyEnv, env)}`, ...projectHeaders(env),
          "X-Nurel-Agent": `nurelcode-${process.pid}/${body ? "voice" : "metadata"}`,
          ...(speech ? { "Content-Type": "application/json" } : {}),
        },
      }).catch(() => {
        signal?.throwIfAborted()
        throw Object.assign(new Error("Could not reach Connect for voice."), { voiceStage: route, transient: true })
      })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      if ([429, 502, 503, 504].includes(response.status)) {
        const seconds = [502, 504].includes(response.status) ? 0.25 : gatewayRetryAfter(response)
        const dispatched = response.headers.get("x-nurel-dispatched")
        if (retry && seconds <= (body ? 10 : 2) && (!body || dispatched === "false")) {
          await delay(seconds * 1000, undefined, { signal })
          return request(route, scope, signal, body, format, false)
        }
        const message = [502, 504].includes(response.status)
          ? `Connect ${speech ? "speech playback" : "transcription"} failed (HTTP ${response.status}).`
          : speech ? "Connect is busy. Try again or use a device voice." : "Connect is busy. Try again later."
        throw Object.assign(new Error(message), { voiceStage: route, transient: true, status: response.status })
      }
      throw new Error(`Connect declined the voice request (HTTP ${response.status}).`)
    }
    if (typeof format === "function") return streamSpeech(response, format)
    return readReply(response, format).catch(() => {
      signal?.throwIfAborted()
      throw new Error(format ? `Connect did not return valid ${format.toUpperCase()} audio.` : "Connect returned an invalid voice response.")
    })
  }

  function playbackVoices(speech) {
    if (speech.scope !== voiceScope) {
      boundVoices.clear()
      voiceScope = speech.scope
    }
    const voices = new Map()
    for (const offer of speech.offers) {
      if (!offer.formats.includes("wav")) continue
      for (const voice of offer.voices) {
        // A provider may adopt a voice ID that this adapter already presented or used.
        const bound = boundVoices.get(voice)
        if (bound && bound !== offer.model) continue
        if (voices.has(voice) && voices.get(voice)?.model !== offer.model) {
          voices.set(voice, null)
          continue
        }
        voices.set(voice, offer)
      }
    }
    for (const [voice, offer] of voices) {
      if (!offer) voices.delete(voice)
    }
    return voices
  }

  function synthesize(speech, offer, text, signal, format, voice) {
    return request("speech", speech.scope, signal, JSON.stringify({
      model: offer.model, input: text, ...(voice && { voice }), response_format: format,
      ...(offer.quality && { quality: offer.quality }), ...(format === "mp3" && { stream: false }),
    }), format)
  }

  return {
    async choices(signal) {
      const speech = await discover("speech", signal)
      if (!speech) return []
      return Array.from(playbackVoices(speech), ([voice, offer]) => ({
        voice, description: offer.descriptions.get(voice), model: offer.model, stream: offer.stream, interactive: offer.interactive,
      }))
    },
    async capabilities(signal) {
      const [speech, transcription] = await Promise.all([discover("speech", signal), discover("transcriptions", signal)])
      captionOffer = transcription
      const voices = speech && playbackVoices(speech)
      if (voices?.size) {
        for (const [voice, offer] of voices) boundVoices.set(voice, offer.model)
      }
      return {
        ...(voices?.size && { speech: { voices: [...voices.keys()], maxChars: Math.min(...Array.from(voices.values(), (offer) => offer.maxChars)) } }),
        ...(transcription && { transcription: transcription.capability }),
      }
    },
    async speak({ text, voice, model }, signal) {
      const speech = await discover("speech", signal)
      const voices = speech && playbackVoices(speech)
      if (!voices?.size && voice == null) throw new Error("Speech is unavailable on Connect.")
      const chosen = voice ?? voices.keys().next().value
      const offer = voices?.get(chosen)
      if (!offer || model && model !== offer.model) throw new Error("Choose an available Connect voice.")
      if (!fitsSpeech(text, offer.maxChars)) throw new Error(`Enter up to ${offer.maxChars} characters for speech.`)
      boundVoices.set(chosen, offer.model)
      return synthesize(speech, offer, text, signal, "wav", chosen)
    },
    async reply(text, signal, format = "mp3", playStream) {
      if (!["wav", "mp3"].includes(format)) throw new Error("Unsupported reply format.")
      const speech = await discover("speech", signal)
      const offers = speech?.offers.filter((offer) => offer.formats.includes(format))
      if (!offers?.length) throw Object.assign(new Error("Spoken replies are unavailable on Connect."), { voiceStage: "speech", transient: true })
      const ready = offers.filter((offer) => fitsSpeech(text, offer.maxChars))
      // A saved ID must still belong to the chosen model on this gateway.
      // Fall back to Auto when the model is offline or the device needs another format.
      const preferred = preference?.voice && playbackVoices(speech).get(preference.voice)
      const voice = preferred && preferred.model === preference.model && ready.includes(preferred) ? preference.voice : undefined
      const offer = voice ? preferred : ready.find((item) => item.interactive) ?? ready[0]
      if (!offer) throw new Error(`Enter up to ${Math.max(...offers.map((item) => item.maxChars))} characters for speech.`)
      if (playStream && format === "wav" && offer.stream) {
        await request("speech", speech.scope, signal, JSON.stringify({
          model: offer.model, input: text, ...(voice && { voice }), response_format: "pcm", stream: true, stream_format: "audio",
          ...(offer.quality && { quality: offer.quality }),
        }), playStream)
        return
      }
      return synthesize(speech, offer, text, signal, format, voice)
    },
    async transcribe({ bytes, mime }, signal, { allowSilence = false, preview = false, language } = {}) {
      // Reuse the negotiated format for disposable caption windows only.
      // request() still checks the account and project on each upload.
      const offer = preview && captionOffer ? captionOffer : await discover("transcriptions", signal)
      if (!preview) captionOffer = offer
      if (!offer) throw Object.assign(new Error("Transcription is unavailable on Connect."), { voiceStage: "transcriptions", transient: true })
      const type = typeof mime === "string" && mime.split(";")[0].trim().toLowerCase()
      if (!offer.capability.formats.includes(type)) throw new Error("Unsupported recording format.")
      if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > offer.capability.maxBytes)
        throw new Error("Recording is empty or too large.")
      const form = new FormData()
      form.set("model", offer.model)
      if (language === "en") form.set("language", language)
      form.set("file", new Blob([bytes], { type }), `recording.${recordings[type]}`)
      const reply = await request("transcriptions", offer.scope, signal, form, undefined, !preview)
      if (typeof reply?.text !== "string" || (allowSilence !== true && !reply.text.trim()) || reply.text.length > 16384 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(reply.text))
        throw new Error("Connect did not return a usable transcript.")
      return reply.text.trim()
    },
  }
}

function validModel(doc) {
  return available(doc) && typeof doc.model === "string" && doc.model.trim() && doc.model.length <= 256
}

function fitsSpeech(text, maxChars) {
  return typeof text === "string" && text.length <= 2 * maxChars && text.trim() && [...text].length <= maxChars
}

function speechOffers(doc, key) {
  const models = Array.isArray(doc?.models) ? doc.models.filter((item) => item?.resident === true)
    : doc?.resident === false ? [] : [doc]
  return models.flatMap((model) => {
    if (!validModel(model) || !Array.isArray(model.response_formats) || !positive(model.max_chars)) return []
    const buffered = model.max_chars_buffered ?? model.max_chars
    if (!positive(buffered)) return []
    const descriptions = new Map()
    for (const item of Array.isArray(model.voices) ? model.voices : []) {
      if (!available(item) || typeof item.id !== "string" || !/^[\w.-]{1,96}$/.test(item.id) || item.id === key) continue
      descriptions.set(item.id, typeof item.description === "string" && !item.description.includes(key)
        ? item.description.replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 64) : "")
    }
    return [{
      model: model.model, voices: [...descriptions.keys()], descriptions, formats: model.response_formats,
      maxChars: Math.min(model.max_chars, buffered, 4096),
      stream: model.streaming === true && model.response_formats.includes("pcm")
        && Array.isArray(model.stream_formats) && model.stream_formats.includes("audio"),
      interactive: model.interactive === true || model.fixed_quality === "standard",
      quality: Array.isArray(model.quality) && ["standard", "draft"].find((item) => model.quality.includes(item)),
    }]
  })
}

function transcriptionOffer(doc) {
  const input = doc.input_formats ?? doc.formats
  const limit = doc.max_bytes ?? doc.max_file_bytes
  if (!Array.isArray(input) || !positive(limit)) return
  if (doc.response_formats !== undefined && (!Array.isArray(doc.response_formats) || !doc.response_formats.includes("json"))) return
  const formats = Object.keys(recordings).filter((type) => input.includes(type) || input.includes(recordings[type]))
  if (formats.length) return { formats, maxBytes: Math.min(limit, 8 * 1024 * 1024) }
}

// Connect streams mono signed 16-bit PCM. Its actual output rate can differ
// from the model's native sample_rate. Never replay a partially spoken turn.
async function streamSpeech(response, play) {
  const rate = Number(response.headers.get("x-nurel-sample-rate"))
  const limit = Math.min(16 * 1024 * 1024, 120 * rate * 2)
  try {
    if (!response.body || response.headers.get("content-type")?.split(";")[0].trim() !== "audio/pcm"
      || !positive(rate) || rate < 8000 || rate > 96000 || Number(response.headers.get("content-length")) > limit)
      throw new Error("Connect returned an invalid PCM stream.")
    async function* samples() {
      let size = 0
      for await (const chunk of response.body) {
        size += chunk.length
        if (size > limit) throw new Error("Voice stream too large.")
        yield chunk
      }
      if (!size || size % 2) throw new Error("Incomplete voice stream.")
    }
    await play(samples(), rate)
  } finally {
    await response.body?.cancel().catch(() => {})
  }
}

// Bound the decoded stream too. A compressed or chunked reply can exceed Content-Length.
async function readReply(response, format) {
  const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase()
  const limit = (format === "wav" ? 16 * 1024 : format === "mp3" ? 2 * 1024 : 256) * 1024
  const allowed = format === "wav" ? ["audio/wav", "audio/wave", "audio/x-wav"]
    : format === "mp3" ? ["audio/mpeg", "audio/mp3"] : ["application/json"]
  if (!allowed.includes(mime) || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel()
    throw new Error("Unexpected voice response")
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > limit) throw new Error("Voice response too large")
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks, size)
  if (!format) return JSON.parse(bytes.toString("utf8"))
  if (!(format === "wav" ? validWav(bytes) : validMp3(bytes))) throw new Error("Invalid speech audio")
  return bytes
}

// PCM WAV can carry metadata before or after the samples. Walk the RIFF chunks
// including their alignment padding and check duration against the actual frame size.
export function validWav(bytes) {
  return Boolean(pcmWav(bytes))
}

export function pcmWav(bytes) {
  if (bytes.length < 44 || bytes.toString("latin1", 0, 4) !== "RIFF" || bytes.readUInt32LE(4) !== bytes.length - 8
    || bytes.toString("latin1", 8, 12) !== "WAVE") return false
  let frame, rate, samples, data
  for (let offset = 12; offset < bytes.length;) {
    if (offset + 8 > bytes.length) return false
    const name = bytes.toString("latin1", offset, offset + 4)
    const length = bytes.readUInt32LE(offset + 4)
    const start = offset + 8
    offset = start + length + length % 2
    if (offset > bytes.length) return false
    if (name === "fmt ") {
      if (frame || length < 16 || bytes.readUInt16LE(start) !== 1 || bytes.readUInt16LE(start + 14) !== 16) return false
      frame = bytes.readUInt16LE(start + 2) * 2
      rate = bytes.readUInt32LE(start + 4)
      if (![2, 4].includes(frame) || rate < 8000 || rate > 96000 || bytes.readUInt16LE(start + 12) !== frame || bytes.readUInt32LE(start + 8) !== rate * frame) return false
    }
    if (name === "data") {
      if (!frame || samples || !length || length % frame) return false
      samples = length / frame
      data = bytes.subarray(start, start + length)
    }
  }
  return samples > 0 && samples <= rate * 120 && { rate, frame, data }
}

const mp3Rates = [44100, 48000, 32000]
const mp3Bitrates = [
  [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
]

function validMp3(bytes) {
  let offset = 0
  if (bytes.toString("latin1", 0, 3) === "ID3") {
    if (bytes.length < 10 || ![2, 3, 4].includes(bytes[3])) return false
    const size = bytes.subarray(6, 10)
    if (size.some((part) => part > 127)) return false
    const footer = bytes[3] === 4 && (bytes[5] & 0x10) ? 10 : 0
    offset = 10 + size.reduce((total, part) => total * 128 + part, 0) + footer
  }
  const tag = bytes.length >= 128 && bytes.toString("latin1", bytes.length - 128, bytes.length - 125) === "TAG"
  const end = bytes.length - (tag ? 128 : 0)
  let frameRate
  while (offset + 4 <= end) {
    const version = (bytes[offset + 1] >> 3) & 3
    if (bytes[offset] !== 0xff || (bytes[offset + 1] & 0xe6) !== 0xe2 || version === 1) return false
    const group = version === 3 ? 1 : 0
    const rate = mp3Rates[(bytes[offset + 2] >> 2) & 3] / (version === 3 ? 1 : version === 2 ? 2 : 4)
    const bitrate = mp3Bitrates[group][bytes[offset + 2] >> 4]
    if (!rate || !bitrate || (frameRate !== undefined && frameRate !== rate)) return false
    frameRate = rate
    offset += Math.floor((group ? 144000 : 72000) * bitrate / rate) + ((bytes[offset + 2] >> 1) & 1)
  }
  return frameRate !== undefined && offset === end
}
