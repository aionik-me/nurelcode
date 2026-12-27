import { recordDigest } from "./record-digest.js"
import { angleDomain } from "./review-angles.js"
import { sendMail } from "./team-mail.js"
import { taskNoticeBody } from "./team-notice-work.js"

// A successful screenshot clears the ordinary failed-command guard even if the
// coder is still trying to diagnose the same scene. Count changed trees, not
// calls, and never interpret prose from the page or vision model as instructions.
export async function previewProgress(store, task, args, head, shot) {
  const actions = (args.actions ?? []).filter(step => step.type !== "wait")
  const text = `${task.title}\n${task.prompt}`
  const game = angleDomain({ paths: ["index.html"], text }) === "web-game" || /\b(?:gameplay|steering|movement controls|controllable|chase camera)\b/i.test(text)
  const keys = actions.filter(step => ["press", "down"].includes(step.type)).map(step => step.key)
  const controls = game && keys.some(key => /^(?:arrow(?:left|right|up|down)|[wasd])$/i.test(key))
  const advice = controls ? { movement: "Camera-relative travel is unverified by this preview. Replay opposing keys from the same moving start, project displacement onto the pre-input camera axes and check the expected signs. Repeat after a turn. Use expect.travel or an equivalent executable check." } : {}
  const graphics = shot.fields.consoleErrors?.some(line => line.startsWith("WebGL error: "))
  const diagnostic = graphics || ["partly", "not in view"].includes(shot.fields.subject)
    || /\b(?:diagnos\w*|isolat\w*|temporary|probe|occlud\w*|occlusion|obstruct\w*|artifact\w*|clipping|disappear\w*|hiding|missing|broken)\b/i.test(args.question ?? "")
  const route = recordDigest([args.path ?? "/", shot.fields.viewport, actions])
  const round = task.counters.reviewRounds
  const history = store.records("preview-progress")
  const file = task.id + ".json"
  const progress = await store.withStoreLock(async () => {
    const prior = await history.read(file)
    if (prior?.round === round && prior.sent) return {}
    const recent = prior?.round === round ? prior.recent : []
    const priorIndex = recent.findIndex(item => item.route === route && item.tree === head.tree)
    const unique = recent.filter((_, index) => index !== priorIndex)
    const item = { route, tree: head.tree, diagnostic: Boolean(diagnostic || recent[priorIndex]?.diagnostic) }
    const next = [...unique, item].slice(-8)
    const reminded = prior?.round === round && prior.reminded
    await history.write(file, { round, recent: next, reminded: Boolean(reminded || controls) })
    const same = next.filter(row => row.route === route)
    const repeated = item.diagnostic && same.length >= 4 && same.filter(row => row.diagnostic).length >= 2
    return { count: repeated ? same.length : 0, remind: controls && !reminded }
  })
  if (!progress.count) return progress.remind ? advice : {}
  const recovery = "Switch from repeated visual edits to a reproducible measurement. Compare the last good and failing frames at the same input and time. Check object bounds, draw counts versus buffer capacity, route intersections, camera clearance and contact where relevant. Restore hidden layers before verifying. Send Main the evidence and request an independent check if blocked."
  const key = recordDigest(["preview-progress", task.id, round])
  const body = await taskNoticeBody(store, task, key, [
    `Automatic team notice: ${task.agent} repeated a preview across ${progress.count} different builds of ${task.id} with recurring diagnostic signals. See screens: ${shot.id} on ${head.commit.slice(0, 10)}. Check progress before assigning work.`,
    "Read the latest evidence. If unresolved, use a free specialist for an independent reproduction on the committed draft, with separate test paths. Keep one writer per file. If resolved, seek submission and start independent remaining work. Do not cancel or duplicate work merely because of this notice.",
    controls ? advice.movement : "",
  ].filter(Boolean).join(" "))
  const sent = await sendMail(store, await store.actor(task.coordinator), { to: "coordinator", intent: "finding", urgent: true, body }, {
    noticeTask: task.id, deliveryKey: key, beforeSend: async () => {
      const current = await store.task(task.id)
      return ["running", "fixing"].includes(current.state) && current.counters.reviewRounds === round && !current.candidate
    },
  })
  if (sent.id) await store.withStoreLock(async () => {
    if ((await history.read(file))?.round === round) await history.write(file, { round, sent: sent.id })
  })
  return { ...advice, recovery }
}
