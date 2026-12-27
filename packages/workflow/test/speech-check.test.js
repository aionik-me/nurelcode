import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { readBible, settledAll, superviseTake } from "../src/continuity.js"
import { readMouths, speechCheck, speechHeard, spokenLines } from "../src/speech-check.js"

// The sound tags the gateway's clip analysis gave the rally cabin take (video_684098…, fasth3).
const tags = [[0, 1, 0.59], [1, 2, 0.56], [2, 3, 0.57], [3, 4, 0.47], [4, 5, 0.64], [5, 6, 0], [6, 7, 0.56]]
  .map(([start, end, speech]) => ({ predicate: "audio_tags", interval: { start_s: start, end_s: end }, state: "inferred", value: { top5: [...speech ? [["Speech", speech]] : [], ["Vehicle", 0.3], ["Car", 0.2]] } }))
// What @vision (neocoder27) answered frame by frame on that take, and on a take made again with the
// line quoted and the driver told to stay silent (2026-11-12).
const both = ["MOUTH left co-driver holding notes: open\nMOUTH right driver: closed\nSPEAKER: left", "MOUTH left co-driver: open\nMOUTH right driver: open\nSPEAKER: left",
  "MOUTH left co-driver: open\nMOUTH right driver: open\nSPEAKER: left", "MOUTH left co-driver: closed\nMOUTH right driver: open\nSPEAKER: left",
  "MOUTH left co-driver: open\nMOUTH right driver: closed\nSPEAKER: left", "MOUTH left co-driver: open\nMOUTH right driver: open\nSPEAKER: left"]
const one = Array.from({ length: 6 }, () => "MOUTH left co-driver: open\nMOUTH right driver: closed\nSPEAKER: left")
const reader = (answers) => ({ model: "nurel/vision", asked: [], async ask(question, pictures) { this.asked.push({ question, pictures }); return answers[this.asked.length - 1] ?? "" } })
const frames = async (times) => times.map((time) => `.nurel/continuity/frames/x-${time}.png`)
const UNQUOTED = "Handheld camera inside a rally car's cabin: the driver saws at the wheel while the co-driver reads pace notes from a notebook. Sound: the co-driver's fast clipped pace notes over a roaring engine"
const QUOTED = 'Handheld camera inside a rally car\'s cabin. Only the co-driver speaks: looking down at his notebook he reads aloud, fast and clipped, "Left four, over crest, keep in, three right." The driver stays silent, lips pressed together.'

test("speech is heard where the sound tags say so; a quotation is a spoken line only when a speaking word leads to it", () => {
  assert.deepEqual(speechHeard(tags).map((item) => [item.start, item.end]), [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [6, 7]])
  assert.deepEqual(speechHeard([{ ...tags[0], state: "unknown" }]), [])
  assert.deepEqual(spokenLines(QUOTED), ["Left four, over crest, keep in, three right."])
  assert.deepEqual(spokenLines('A shop front with a sign that reads "OPEN" and a banner "FINISH"'), [])
  assert.deepEqual(spokenLines('The barista looks up and says, "Your flat white is ready."'), ["Your flat white is ready."])
  // As the tool's sound field shows it: single quotes, an apostrophe before them that is not one.
  assert.deepEqual(spokenLines("the co-driver's voice: he reads aloud, fast: 'Left four, over crest'; the driver stays silent, lips pressed together"), ["Left four, over crest"])
  assert.deepEqual(spokenLines("She whispers ‘not yet’ to the dog"), ["not yet"])
  assert.deepEqual(readMouths("**MOUTH** Center the host: **open**\nMOUTH right guest at desk: hidden\nSPEAKER: middle"), { faces: [{ place: "centre", who: "the host", mouth: "open" }, { place: "right", who: "guest at desk", mouth: "hidden" }], speaker: "centre" })
})

test("the rally take: made-up words from both mouths are found; made again with the line quoted and given to one, nothing is", async () => {
  const seen = reader(both)
  const found = await speechCheck({ shot: { prompt: UNQUOTED }, facts: tags, reader: seen, frames })
  assert.deepEqual(found.map((finding) => [finding.kind, finding.severity]), [["speech", "minor"], ["speech", "major"]])
  assert.match(found[0].what, /^Speech is heard \(0-7 s, the clip analysis's sound tags\) but the prompt quotes no line, so the model made up the words/)
  assert.match(found[0].what, /quote the exact words, say who says them, and that the others stay silent with lips closed\.$/)
  assert.match(found[1].what, /^The driver \(right of the picture\) talks too: lips apart in 4 of 6 frames during speech \(at [\d., ]+ s, seen frame by frame\), while the prompt gives the speech to the co-driver holding notes \(left of the picture\)/)
  // Six frames from the stretches where speech is heard, each asked on its own.
  assert.equal(seen.asked.length, 6)
  assert.ok(seen.asked.every((item) => item.pictures.length === 1 && /What its prompt says about speech: Handheld camera/.test(item.question)))
  const again = reader(one)
  assert.deepEqual(await speechCheck({ shot: { prompt: QUOTED }, facts: tags, reader: again, frames }), [])
  assert.match(again.asked[0].question, /What its prompt says about speech: "Left four, over crest, keep in, three right\."/)
})

test("speech is not looked at where none is heard, and without frames only the missing line is said", async () => {
  const silent = reader(both)
  assert.deepEqual(await speechCheck({ shot: { prompt: UNQUOTED }, facts: tags.map((fact) => ({ ...fact, value: { top5: [["Vehicle", 0.5]] } })), reader: silent, frames }), [])
  assert.equal(silent.asked.length, 0)
  const blind = await speechCheck({ shot: { prompt: "A cafe at dawn" }, facts: tags })
  assert.deepEqual(blind.map((finding) => finding.severity), ["minor"])
  assert.match(blind[0].what, /; for no speech, leave voices out of the sound\.$/)
  // A line in the sound counts as the take's own.
  assert.deepEqual(await speechCheck({ shot: { prompt: "A cafe at dawn", sound: 'The barista says, "Order up."' }, facts: tags }), [])
})

test("two people talking where no one is given the speech is a minor finding; one read in six is not talking", async () => {
  const chatter = Array.from({ length: 6 }, (_, index) => `MOUTH left man: open\nMOUTH right woman: ${index < 3 ? "open" : "closed"}\nSPEAKER: none`)
  const found = await speechCheck({ shot: { prompt: "Two friends at a cafe table at dawn" }, facts: tags, reader: reader(chatter), frames })
  assert.deepEqual(found.map((finding) => finding.severity), ["minor", "minor"])
  assert.match(found[1].what, /^man \(left of the picture\) and woman \(right of the picture\) all talk \(lips apart in 6, 3 of 6 frames during speech, seen frame by frame\) where the prompt describes no speech\.$/)
  const once = one.map((answer, index) => index === 2 ? answer.replace("right driver: closed", "right driver: open") : answer)
  assert.deepEqual(await speechCheck({ shot: { prompt: QUOTED }, facts: tags, reader: reader(once), frames }), [])
})

test("the supervisor records a take's speech findings as decided, beside what the review found", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-speech-")))
  t.after(() => settledAll().then(() => rm(workspace, { recursive: true, force: true })))
  const answers = [...both]
  const vision = { model: "nurel/vision", ask: async (question) => /MOUTH </.test(question) ? answers.shift() : /FRONT <subject>/.test(question) ? "" : '{"ends":"the cabin, both crew facing forward"}' }
  const shot = { id: "view-1-aaaaaaa1", at: Date.now(), kind: "video", file: "takes/cabin.mp4", frames: [{ name: "view-1-aaaaaaa1.png" }], prompt: UNQUOTED, plan: { plan: "rally", number: 1, camera: "handheld, locked to the cabin" } }
  await superviseTake({ workspace, shot, session: "ses_main", reader: vision, frames, analyze: async () => ({ facts: { schema_version: "va-facts/0.1", facts: tags, input: { duration_s: 7.3, width: 1280 } } }) })
  await settledAll()
  const bible = await readBible(workspace, "rally")
  assert.deepEqual(bible.findings.map((finding) => [finding.kind, finding.severity, finding.status]), [["speech", "minor", "open"], ["speech", "major", "open"]])
  assert.equal(bible.takes["view-1-aaaaaaa1"].checked, "checked")
})
