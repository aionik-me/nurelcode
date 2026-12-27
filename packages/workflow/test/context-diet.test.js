import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { repository } from "./fixtures/team-repo.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { buildConfig } from "../src/config.js"
import { goalTools } from "../src/goal-tools.js"
import { applyProjectChange, decideProposal, proposeGoalChange, recordCheckpoint } from "../src/goal.js"
import { HOST } from "../src/lock.js"
import { openConsultation, publishPost, updateConsultation } from "../src/council-store.js"
import { transcript } from "../src/engine/index.js"
import blenderPlugin from "../src/blender-plugin.js"
import councilPlugin from "../src/council-plugin.js"
import generationPlugin from "../src/generation-plugin.js"
import orchestrationPlugin from "../src/orchestration-plugin.js"
import spillPlugin from "../src/spill-plugin.js"
import teamPlugin from "../src/team-plugin.js"

const REASONING = [168, 338, 4396, 86, 454, 274, 6044, 12595, 12138, 345, 93, 17397, 456, 6525, 2211, 530, 151, 13534, 376, 1844, 4918, 8233, 1601, 1741, 6429,
  73, 93, 122, 5147, 12919, 5088, 1675, 4359, 531, 3971, 11750, 1316, 465, 2030, 52, 68, 369, 544, 118, 533, 16768, 601, 253, 175, 958, 5612, 790]
const TEXT = [1500, 132, 1972, 9, 1031, 148, 124, 210, 1784, 540, 1138, 191, 163, 160, 148, 237, 154, 149, 185, 2138, 540, 1669, 1138, 469, 1872, 540, 1140, 470, 2083]
// The 50,769-character result is one the runtime had already cut to its own limit.
const BASH = [194, 1624, 45, 31, 100, 29, 1823, 2601, 3001, 145, 19765, 3854, 50769, 4519, 3966]
const RUNTIME_CUT = 50769
// Calls whose results NurelCode does not shape, as [tool, input characters, output characters, count].
const OTHERS = [["write", 13100, 24, 1], ["workflow_task_status", 2, 8786, 1], ["workflow_goal_record", 1370, 570, 4], ["workflow_inbox", 12, 5348, 1],
  ["workflow_goal_plan", 2549, 80, 2], ["todowrite", 1133, 1316, 2], ["workflow_team_propose", 366, 320, 6], ["workflow_council_ask", 2703, 299, 1],
  ["workflow_task_cancel", 179, 327, 4], ["workflow_agents_status", 2, 1768, 1], ["workflow_lesson_propose", 750, 92, 2], ["workflow_git_init", 15, 149, 1],
  ["grep", 107, 0, 1], ["workflow_lessons", 30, 32, 1]]
// The runtime's own cap on a tool's result (2,000 lines or 51,200 bytes): it keeps the head, saves
// the whole result and says where.
const CAP = { lines: 2000, bytes: 51200 }
const MODEL = { providerID: "lan", id: "deepseek", api: { npm: "@ai-sdk/openai-compatible", id: "deepseek" }, capabilities: { interleaved: { field: "reasoning_content" } } }
// Main's generation policy: a 262,144-token slot, whose fifth the runtime keeps free, so it compacts at the trigger.
const POLICY = { reasoningRetention: "all", context: 262144, trigger: 209715 }
const main = { sessionID: "ses_main", agent: "nurel", messageID: "msg_main", abort: new AbortController().signal, metadata() {} }

test("a realistic team main's request, measured part by part", { timeout: 180000 }, async (t) => {
  const repo = await repository(t)
  const directory = repo.directory
  const results = { ...await goalAndPlan(directory), ...await council(directory), task_start: await taskStarts(t, repo), blender: await blenderRuns(directory) }
  const stored = await mainSession(results, await spillPlugin({ directory }, { workspace: directory }))
  const system = (await readFile(new URL("./fixtures/model-visible/main-team.md", import.meta.url), "utf8")).length
  const characters = (messages) => system + JSON.stringify(transcript.modelMessages(messages, MODEL)).length
  // The last request before the runtime would choose to compact: its stored count of the last step
  // (at 3 characters a token) is still under main's trigger (a 262,144-token slot less its fifth), so it
  // has not chosen a summary yet, and this request with a reply would cross the trigger. A reply is the
  // least growth the transform allows for one (pruneCutoff's room), so main thinks in the turn in
  // progress for exactly as long as the history and main's golden prompt leave the request short of
  // that point; a change to the prompt's size cannot move the request off it. Pruning keeps the turn in
  // progress as it keeps the prompt, so that thinking makes the pruned share no larger.
  const room = Math.max(4096, Math.ceil(POLICY.trigger * 0.03))
  const short = (POLICY.trigger - room) * 3 - characters(stored)
  if (short > 0) stored[stored.findLastIndex((message) => message.info.role === "user") + 1].parts.unshift({ id: "prt_r_turn", type: "reasoning", text: filler("Thinking", short) })
  const before = characters(stored)
  stored.at(-1).info.tokens = { input: Math.ceil((before - stored.at(-1).parts.at(-1).state.output.length) / 3), output: 0, cache: { read: 0, write: 0 } }
  assert.ok(stored.at(-1).info.tokens.input < POLICY.trigger && Math.ceil(before / 3) + room >= POLICY.trigger,
    `the request is ${Math.ceil(before / 3)} tokens: its count must be under the trigger (${POLICY.trigger}) and the request with a reply (${room}) must reach it`)
  const generation = await generationPlugin({}, { models: { "lan/deepseek": POLICY }, providers: [], workspace: directory })
  // The control: the same session while its count was a reply lower, so this request with a reply stays
  // under the trigger and the transform leaves every byte as stored.
  const earlier = structuredClone(stored)
  earlier.at(-1).info.tokens.input -= room
  const control = { messages: structuredClone(earlier) }
  await generation["experimental.chat.messages.transform"]({}, control)
  assert.deepEqual(control.messages, earlier, "short of the compaction point, the transform prunes nothing")
  const output = { messages: structuredClone(stored) }
  await generation["experimental.chat.messages.transform"]({}, output)
  const session = output.messages
  const wire = transcript.modelMessages(session, MODEL)
  assert.ok(wire, "the session converts to the request the runtime sends")
  const total = system + JSON.stringify(wire).length
  t.diagnostic(`before the transform: ${before} characters (${Math.ceil(before / 3)} tokens at 3 a token)`)
  const parts = session.flatMap((message) => message.parts)
  const sum = (list) => list.reduce((value, item) => value + item, 0)
  const tools = Object.entries(Object.groupBy(parts.filter((part) => part.type === "tool"), (part) => part.tool))
    .map(([tool, calls]) => [tool, calls.length, sum(calls.map((part) => JSON.stringify(part.state.input).length)), sum(calls.map((part) => part.state.output.length))])
    .sort((a, b) => b[2] + b[3] - a[2] - a[3])
  t.diagnostic(`main's request: ${total} characters (system prompt and tools ${system}, reasoning ${sum(parts.filter((part) => part.type === "reasoning").map((part) => part.text.length))}, text ${sum(parts.filter((part) => part.type === "text").map((part) => part.text.length))})`)
  for (const [tool, count, input, output] of tools) t.diagnostic(`  ${tool} ×${count}: input ${input}, results ${output}`)
  // Each result NurelCode shapes, on average per call, and the request at the compaction point.
  const average = Object.fromEntries(tools.map(([tool, count, , output]) => [tool, Math.round(output / count)]))
  assert.ok(average.workflow_council_result < 4000 && average.workflow_council_reply < 300 && average.workflow_goal_status < 2500 && average.workflow_plan_revise < 2000
    && average.workflow_task_start < 1200 && average.workflow_blender < 2500, JSON.stringify(average))
  assert.ok(total < before * 0.65 && Math.ceil(total / 3) + room < POLICY.trigger, `pruned at the compaction point, the request is ${total} characters against ${before}, back under the trigger`)
})

async function goalAndPlan(directory) {
  const proposal = await proposeGoalChange(directory, { action: "goal", reason: "User request", by: "nurel", payload: {
    statement: "Ship a browser 3D scene (Vite + TypeScript + three.js) of a photoreal biplane inside a hangar, with real Blender-authored GLB assets and working movement controls for the aircraft and the camera.",
    constraints: ["Vite + TypeScript + three.js only; no game engine.", "All 3D assets authored in Blender via workflow_blender (headless), exported as glTF/GLB with +Y up and applied transforms."],
    criteria: [
      "App builds and runs: npm install and npm run build pass, and the dev server serves the scene without console errors.",
      "Biplane is a real Blender-authored GLB with baked PBR textures (base color, normal, roughness), a spinning propeller, moving control surfaces and wheels, at a plausible scale in meters, under 200k triangles and 2048 px textures.",
      "Hangar shell and props are Blender-authored GLBs with baked materials, and the light sidecar positions the scene's lights to match the baked lighting.",
      "Movement controls: throttle spins the propeller, the plane taxis with steering, and the control surfaces answer the keys.",
      "Camera controls: orbit, follow and cockpit views switch with keys, and the follow camera never clips into the hangar walls at any speed.",
      "Ultra-realism: IBL lighting, shadows and post-processing at 60 fps at 1080p.",
      "Visual verification: app_view screenshots of each view match the golden frames within the agreed tolerance.",
    ] } })
  await decideProposal(directory, proposal.id, { accept: true, by: "user" })
  for (const index of [1, 2, 3]) await recordCheckpoint(directory, { by: "nurel", summary: `Checkpoint ${index}: ${"the baseline scaffold merged, the biplane GLB exported with baked textures and the hangar shell is in progress; ".repeat(6)}`.slice(0, 990),
    next: "Integrate the hangar assets, wire the light sidecar and verify each camera view against its golden frame.", blockers: "Cycles bakes at 2048 take several minutes per map on this CPU." })
  for (const text of ["Bake procedural materials to images before export; three.js shows procedural nodes flat.", "Run workflow_blender scripts from a .py file changed in parts, never one long inline script."])
    await applyProjectChange(directory, { action: "lesson", payload: { text }, reason: "A coder's export came out flat in three.js", by: "nurel" })
  const goal = goalTools({ client: {}, directory }, { workspace: directory, coordinator: "nurel" })
  const status = await goal.tools.workflow_goal_status.execute({}, main)
  const orchestration = await orchestrationPlugin({ directory, client: {} }, { workspace: directory, coordinator: "nurel" })
  const tools = orchestration.tool
  const title = (index) => `Milestone ${index}: ${"build, verify and screenshot the hangar scene part ".repeat(2)}`.slice(0, 120)
  const plan = Array.from({ length: 15 }, (_, index) => ({ title: title(index + 1), criteria: [`C${(index % 7) + 1}`], tasks: [{ title: `Task for milestone ${index + 1}`, agent: "coder-1" }] }))
  const set = [await tools.workflow_plan_set.execute({ milestones: plan, sign_off: false }, main),
    await tools.workflow_plan_set.execute({ milestones: plan.map((item, index) => ({ ...item, id: `M${index + 1}` })), sign_off: true, expected_version: 1 }, main)]
  const kept = Array.from({ length: 15 }, (_, index) => ({ id: `M${index + 1}` }))
  const revise = [
    await tools.workflow_plan_revise.execute({ expected_version: 2, reason: "The baseline scaffold merged and the biplane task is running", milestones: kept.map((item, index) => ({ ...item, status: index === 0 ? "done" : index === 1 ? "active" : undefined })) }, main),
    await tools.workflow_plan_revise.execute({ expected_version: 3, reason: "The council found the asset pipeline needs a golden frame and baked textures first", trigger: "council",
      milestones: [...kept.slice(0, 8), ...Array.from({ length: 8 }, (_, index) => ({ title: title(16 + index), criteria: [`C${(index % 7) + 1}`] }))] }, main),
    await tools.workflow_plan_revise.execute({ expected_version: 4, reason: "The golden frame and the biplane asset are merged and verified", milestones: [...kept.slice(0, 8).map((item, index) => ({ ...item, status: index < 3 ? "done" : undefined })),
      ...Array.from({ length: 8 }, (_, index) => ({ id: `M${16 + index}`, status: index === 0 ? "active" : undefined }))] }, main),
  ]
  return { workflow_goal_status: Array(4).fill(status), workflow_plan_set: set, workflow_plan_revise: revise }
}

// A consultation like the live one: three members, five investigation requests and a board of
// long posts; main answers each request and reads the result three times.
async function council(directory) {
  const plugin = await councilPlugin({ directory, client: {} }, { workspace: directory, registry: path.join(directory, "no-registry.json"), coordinator: "nurel", engines: new Map() })
  const { teamStore } = await import("../src/team-store.js")
  const team = await teamStore(directory)
  const long = (label, size) => `${label}: ${"The smoke test ran: npm run build passed in 41 s; three.js loads hangar.glb at 2.1 MB; 42 fps at 1080p. ".repeat(Math.ceil(size / 100))}`.slice(0, size)
  const members = ["skeptic", "pragmatist", "ideation"].map((name) => ({ name, description: `The ${name}`, model: "lan/deepseek" }))
  const opened = await openConsultation(team, { kind: "council", owner: "ses_main", question: long("Question", 2700), origin: "main", members, settings: { postsPerMember: 4, stepsPerTurn: 40 } })
  for (const [index, member] of ["skeptic", "pragmatist", "ideation", "skeptic", "pragmatist", "ideation", "skeptic", "pragmatist", "ideation", "skeptic"].entries())
    await publishPost(team, opened.id, { member, kind: index < 3 ? "opening" : "discussion", content: { text: long(`${member} post ${index}`, 12000), verdict: "concerns",
      points: [long("point", 1500), long("point", 1500)], evidence: [long("evidence", 1000)], ...index >= 3 && index < 8 ? { request: { scope: long("scope", 120), question: long("question", 700) } } : {} } })
  const requests = Array.from({ length: 5 }, (_, index) => ({ id: `req-${index + 1}`, member: members[index % 3].name, letter: "ABC"[index % 3], scope: long("scope", 120),
    question: long("In three short workflow_blender runs", 700), status: "open", seq: index + 4, announced: true }))
  // Driven elsewhere (by a live process on this host), so main's replies only record their answers here.
  await updateConsultation(team, opened.id, (record) => ({ ...record, phase: "waiting", requests, driver: { pid: process.ppid, host: HOST, token: "elsewhere", at: Date.now() },
    members: record.members.map((member) => ({ ...member, status: "ready", start: "cold" })), board: { cycle: 2, order: members.map((member) => member.name), index: 0, spoke: true, posts: {}, bonus: 0, ask: null, out: [], seen: {}, applied: 10 } }))
  const reply = []
  for (const request of requests) reply.push(await plugin.tool.workflow_council_reply.execute({ id: opened.id, request: request.id, text: long("Findings", 4100) }, main))
  const result = []
  for (const _ of [1, 2, 3]) result.push(await plugin.tool.workflow_council_result.execute({ id: opened.id }, main))
  await plugin.dispose()
  return { workflow_council_reply: reply, workflow_council_result: result, councilID: opened.id }
}

// Four starts on a team of four coders, each with a brief of about 10k characters.
async function taskStarts(t, repo) {
  const registry = teamRegistry()
  registry.providers.worker = { kind: "openai-compatible", baseURL: "http://coder.invalid/v1", models: { coder: { id: "fixture-coder", tools: true, context: 262144, contextMode: "manual" } } }
  for (const name of ["glm-coder", "coder-2", "coder-3", "coder-4"]) registry.specialists[name] = { ...structuredClone(registry.specialists["glm-coder"]), model: "worker/coder", description: name }
  const filename = path.join(repo.directory, ".nurel", "workflow.json")
  await writeFile(filename, JSON.stringify(registry))
  const sessions = []
  const client = { session: {
    list: async (args) => ({ data: sessions.filter((session) => session.directory === args.query.directory && session.title === args.query.search) }),
    create: async (args) => { const session = { id: `ses_${sessions.length}`, directory: args.query.directory, ...args.body }; sessions.push(session); return { data: session } },
    messages: async () => ({ data: [] }), status: async () => ({ data: {} }), abort: async () => ({ data: true }),
    promptAsync: async () => ({ data: {} }), prompt: () => new Promise(() => {}),
  } }
  const options = buildConfig(registry, filename, repo.directory, {}).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const hooks = await teamPlugin({ directory: repo.directory, client }, options)
  t.after(() => hooks.dispose())
  await hooks["chat.message"]({ agent: "nurel", sessionID: "ses_main" }, { message: { id: "msg_main", role: "user" }, parts: [] })
  const brief = (title) => `${title}\n\n${"Requirements: export the GLB with +Y up and applied transforms, bake base color, normal and roughness at 2048, keep it under 200k triangles, and verify the renders against the spec before submitting. ".repeat(48)}`.slice(0, 10250)
  const titles = ["Baseline scaffold: Vite + TS + three.js engine core, contracts doc, grey-box placeholders", "Biplane asset in Blender with baked PBR textures and moving parts",
    "Hangar asset in Blender: hangar.glb shell + props.glb clutter with baked PBR and light sidecar", "Movement controls: throttle, taxi with steering, control surfaces"]
  const started = []
  for (const [index, title] of titles.entries())
    started.push(await hooks.tool.workflow_task_start.execute({ agent: ["glm-coder", "coder-2", "coder-3", "coder-4"][index], title, prompt: brief(title), paths: [`src/part-${index}/**`], profile: "deep", tier: "T1", serves: `C${index + 1}` }, main))
  for (const result of started) await hooks.tool.workflow_task_cancel.execute({ task_id: JSON.parse(result).id }, main).catch(() => undefined)
  return started
}

async function blenderRuns(directory) {
  const bin = path.join(directory, ".nurel", "fake-blender")
  await mkdir(bin, { recursive: true })
  const log = path.join(bin, "run.log")
  await writeFile(log, Array.from({ length: 60 }, (_, index) => `STEP {"row": "concrete_roughness_tile_${index}", "res": 1024, "compute_seconds": 0.2093, "png_bytes": 262712, "mean": 0.5574, "seam_ok": true}`).join("\n"))
  const executable = path.join(bin, "blender")
  await writeFile(executable, `#!/bin/sh
script=""
while [ $# -gt 0 ]; do
  case "$1" in -P) script="$2"; shift 2 ;; --) shift; break ;; *) shift ;; esac
done
case "$script" in
  */plugins/blender/inspect.py)
    views=""
    for name in front right back left material wireframe; do
      printf 'png %s' "$name" > "$3/$name.png"
      views="$views\${views:+,}{\\"view\\":\\"$name\\",\\"label\\":\\"$name view\\",\\"file\\":\\"$3/$name.png\\",\\"seconds\\":1.5}"
    done
    printf '{"format":"glb","gltf":{"version":"2.0","generator":"fake","extensionsUsed":[],"extensionsRequired":[],"scaledNodes":[],"scaledNodeCount":0},"fileBytes":4,"externalBytes":0,"objects":9,"meshes":9,"meshData":9,"triangles":48210,"vertices":30112,"materials":6,"materialNames":["Wood"],"textures":[{"name":"wood_base","width":2048,"height":2048}],"textureCount":1,"animations":0,"bounds":{"min":[-4.5,0,-4],"max":[4.5,2.9,4],"size":[9,2.9,8],"center":[0,1.45,0]},"renders":{"engine":"%s","samples":%s,"width":%s,"height":%s,"views":[%s]}}' "$4" "$5" "$6" "$7" "$views" > "$2" ;;
  *)
    cat "${log}"
    echo "Warning: 3 materials use procedural nodes; baking them" >&2
    for out; do printf 'glTF' > "$out"; done ;;
esac
`, { mode: 0o755 })
  await writeFile(path.join(directory, "build.py"), "import bpy\n")
  // Main's own plugin finds Blender as a launch does; NURELCODE_BLENDER names the stand-in.
  const previous = process.env.NURELCODE_BLENDER
  process.env.NURELCODE_BLENDER = executable
  const plugin = await blenderPlugin({ directory, client: {} }, { workspace: directory, coordinator: "nurel" })
  const runs = []
  for (const index of Array.from({ length: 10 }, (_, value) => value)) {
    const outputs = index >= 7 ? [`public/models/part-${index}.glb`] : []
    if (outputs.length) await mkdir(path.join(directory, "public/models"), { recursive: true })
    runs.push(await plugin.tool.workflow_blender.execute({ script: "build.py", args: outputs, outputs }, { ...main, callID: `call_blender_${index}` }))
  }
  if (previous === undefined) delete process.env.NURELCODE_BLENDER
  else process.env.NURELCODE_BLENDER = previous
  return runs
}

function filler(label, size) {
  return `${label} ${"Checked the hangar scene: the build passes, the GLB loads and the propeller spins about its thinnest axis. ".repeat(Math.ceil(size / 100))}`.slice(0, size)
}

async function mainSession(results, spill) {
  const bash = (size) => size === RUNTIME_CUT ? `${filler("npm test", size - 175)}\n\n...12000 bytes truncated...\n\nThe tool call succeeded but the output was truncated. Full output saved to: /data/tool-output/tool_0001\nUse Grep to search the full content.`.slice(0, size) : filler("$ npm test", size)
  const inputs = { workflow_task_start: (index) => ({ agent: "coder-1", title: "Hangar asset", prompt: filler("Brief", 10250), profile: "deep" }),
    workflow_blender: () => ({ script: filler("import bpy", 5585), outputs: [] }), workflow_council_reply: (index) => ({ id: results.councilID, request: `req-${index + 1}`, text: filler("Findings", 4100) }),
    workflow_plan_revise: () => ({ expected_version: 3, reason: "The council found the asset pipeline needs a golden frame first", milestones: filler("M1", 3300) }),
    workflow_plan_set: () => ({ sign_off: true, milestones: filler("M1", 1600) }), workflow_goal_status: () => ({}), workflow_council_result: () => ({ id: results.councilID }) }
  const calls = [
    ...BASH.map((size) => ({ tool: "bash", input: { command: filler("npm test", 335), description: "Run the tests" }, output: bash(size), cut: size === RUNTIME_CUT })),
    ...["workflow_task_start", "workflow_blender", "workflow_council_reply", "workflow_goal_status", "workflow_plan_revise", "workflow_plan_set", "workflow_council_result"]
      .flatMap((tool) => results[tool === "workflow_task_start" ? "task_start" : tool === "workflow_blender" ? "blender" : tool].map((output, index) => ({ tool, input: inputs[tool](index), output }))),
    ...OTHERS.flatMap(([tool, input, output, count]) => Array.from({ length: count }, () => ({ tool, input: { value: filler(tool, input) }, output: filler(tool, output) }))),
  ]
  // A fixed interleaving, so every run measures the same history. Each result passes the hooks that
  // shape a runtime tool's result as it is stored: the runtime's own cap, then NurelCode's spill.
  const ordered = await Promise.all(calls.map((call, index) => ({ call, key: (index * 37) % calls.length })).sort((a, b) => a.key - b.key).map(async (item, index) => {
    const output = { output: runtimeCut(item.call.output), metadata: item.call.cut || runtimeCut(item.call.output) !== item.call.output ? { truncated: true } : {} }
    await spill["tool.execute.after"]?.({ tool: item.call.tool, sessionID: "ses_main", callID: `call_${index}`, args: item.call.input }, output)
    return { ...item.call, ...output }
  }))
  const user = (index, text) => ({ info: { id: `msg_u${String(index).padStart(3, "0")}`, sessionID: "ses_main", role: "user", agent: "nurel", model: { providerID: "lan", modelID: "deepseek" }, time: { created: index + 1 } },
    parts: [{ id: `prt_u${index}`, type: "text", text }] })
  return ordered.flatMap((call, index) => [
    ...index % 10 === 0 ? [user(index, index ? filler("[Team] A task merged; the coder is free", 420) : filler("Build the hangar scene", TEXT[0]))] : [],
    { info: { id: `msg_a${String(index).padStart(3, "0")}`, sessionID: "ses_main", role: "assistant", parentID: `msg_u${String(index - index % 10).padStart(3, "0")}`, providerID: "lan", modelID: "deepseek", agent: "nurel", mode: "nurel",
      finish: "tool-calls", time: { created: index + 2, completed: index + 3 } },
    parts: [
      ...REASONING[index] ? [{ id: `prt_r${index}`, type: "reasoning", text: filler("Thinking", REASONING[index]) }] : [],
      ...TEXT[index + 1] ? [{ id: `prt_t${index}`, type: "text", text: filler("Status", TEXT[index + 1]) }] : [],
      { id: `prt_c${index}`, type: "tool", tool: call.tool, callID: `call_${index}`, state: { status: "completed", input: call.input, output: call.output, title: call.tool, metadata: call.metadata, time: { start: 1, end: 2 } } },
    ] },
  ])
}

function runtimeCut(output) {
  if (output.split("\n").length <= CAP.lines && Buffer.byteLength(output) <= CAP.bytes) return output
  const head = output.split("\n").slice(0, CAP.lines).join("\n").slice(0, CAP.bytes)
  return `${head}\n\n...${output.length - head.length} bytes truncated...\n\nThe tool call succeeded but the output was truncated. Full output saved to: /data/tool-output/tool_0002\nUse Grep to search the full content or Read with offset/limit to view specific sections.`
}
