import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { nurelFolders } from "../folders.js"

export const recognitionChoices = [
  { value: "auto", title: "Connect · Auto", description: "Detect the language on Connect" },
  { value: "tiny-en", title: "Local · English", description: "TinyASR on this host · no audio upload to Connect" },
  { value: "hybrid-en", title: "Hybrid · English", description: "Local captions · Connect receives the finished recording" },
  { value: "connect-en", title: "Connect · English", description: "Use English for both captions and finished recordings" },
]

export function talkRecognition(preference, advisor = false, env = process.env) {
  return env.NURELCODE_VOICE_TRIAL || (advisor ? undefined : preference.recognition)
}

// One preference on this host, shared by terminal and paired phone. Never
// store a gateway address, a transcript, or any audio in this file.
export async function voicePreferences(env = process.env) {
  const file = path.join(nurelFolders(env).config, "voice.json")
  const saved = await readFile(file, "utf8").then(JSON.parse).catch(() => undefined)
  return {
    ...(recognitionChoices.some(item => item.value !== "auto" && item.value === saved?.recognition) && { recognition: saved.recognition }),
    ...(["button", "option"].includes(saved?.pushToTalk) && { pushToTalk: saved.pushToTalk }),
    ...(saved?.draftReplies === false && { draftReplies: false }),
    ...(saved?.autoSend === true && { autoSend: true }),
    acknowledgments: saved?.acknowledgments !== false,
    ...(saved?.bargeIn === true && saved?.releaseMic !== true && { bargeIn: true }),
    ...(saved?.captions === false && { captions: false }),
    ...(saved?.releaseMic === true && { releaseMic: true }),
    ...(saved?.systemPlayer === true && { systemPlayer: true }),
    ...(typeof saved?.microphone === "string" && /^[^\p{C}]{1,300}$/u.test(saved.microphone) && { microphone: saved.microphone }),
    ...(typeof saved?.macVoice === "string" && /^[^\p{C}]{1,160}$/u.test(saved.macVoice) && { macVoice: saved.macVoice }),
    ...(typeof saved?.model === "string" && typeof saved.voice === "string" && { model: saved.model, voice: saved.voice }),
  }
}

export async function saveVoicePreferences({ model, voice, macVoice, autoSend, draftReplies, acknowledgments, microphone, systemPlayer, captions, releaseMic, bargeIn, pushToTalk, recognition }, env = process.env) {
  const folder = nurelFolders(env).config
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const file = path.join(folder, "voice.json")
  const temp = file + "." + randomUUID()
  try {
    await writeFile(temp, JSON.stringify({ model, voice, macVoice, autoSend, draftReplies, acknowledgments, microphone, systemPlayer, captions, releaseMic, bargeIn, pushToTalk, recognition }) + "\n", { mode: 0o600, flag: "wx" })
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true })
  }
}
