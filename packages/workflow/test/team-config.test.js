import { test } from "node:test"
import assert from "node:assert/strict"
import { validateRegistry, serverKey } from "../src/registry.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { agentRole, agentBounds, laneKey, teamPolicy, TEAM_DEFAULTS, teamRoster, renderTeam, rosterDigest, diffRoster, rosterNotice, freezeTask, updateTeam, preferenceOf, teamReport, pathOverlaps } from "../src/team-config.js"
import { placements } from "../src/team-placement.js"

test("team fields validate: roles on native agents, coder-only limits, bounded profiles and patterns", () => {
  const valid = teamRegistry()
  assert.equal(agentRole(valid.specialists["glm-coder"]), "coder")
  assert.equal(agentRole(valid.specialists["code-review"]), "reviewer")
  assert.equal(agentRole(valid.specialists["image-to-text"]), undefined)
  const invalid = (change, pattern) => {
    const registry = teamRegistry()
    change(registry)
    assert.throws(() => validateRegistry(registry), pattern)
  }
  invalid((r) => { r.specialists["glm-coder"].role = "writer" }, /Invalid role for glm-coder/)
  invalid((r) => { r.specialists["image-to-text"].role = "coder" }, /Invalid role for image-to-text/)
  invalid((r) => { r.specialists["glm-coder"].profile = "x".repeat(4001) }, /Invalid profile for glm-coder/)
  invalid((r) => { r.specialists["code-review"].paths = ["src/**"] }, /paths applies to coders/)
  invalid((r) => { r.specialists["glm-coder"].paths = ["../outside/**"] }, /Invalid paths for glm-coder/)
  invalid((r) => { r.specialists["glm-coder"].paths = ["/etc/**"] }, /Invalid paths for glm-coder/)
  invalid((r) => { r.specialists["glm-coder"].paths = [] }, /Invalid paths for glm-coder/)
  invalid((r) => { r.specialists["glm-coder"].paths = [" /etc/**"] }, /Invalid paths for glm-coder/)
  invalid((r) => { r.specialists["glm-coder"].bash = [""] }, /Invalid bash for glm-coder/)
  invalid((r) => { r.specialists["glm-coder"].timeoutMs = 0 }, /Invalid timeoutMs for glm-coder/)
  invalid((r) => { r.specialists["glm-coder"].modelRequests = 1.5 }, /Invalid modelRequests for glm-coder/)
  invalid((r) => { r.specialists["image-to-text"].toolCalls = 10 }, /Invalid toolCalls for image-to-text/)
})

test("team settings validate commands, ranges, merge policy, branch names and per-destination maps", () => {
  const destination = serverKey(teamRegistry().providers.lan.baseURL)
  const ollama = serverKey(teamRegistry().providers.ollama.baseURL)
  const valid = teamRegistry()
  valid.team = { worktreeSetup: "npm ci", test: "npm test", reviewRounds: 2, queueLimit: 4, merge: "manual", target: "dev",
    concurrency: { [ollama]: 2 }, prefillLimit: { [destination]: 1 }, reconcile: { [destination]: "slots", [ollama]: "trust-disconnect" } }
  validateRegistry(valid)
  const invalid = (team, pattern) => {
    const registry = teamRegistry()
    registry.team = team
    assert.throws(() => validateRegistry(registry), pattern)
  }
  invalid([], /team must be an object/)
  invalid({ unknown: 1 }, /Unknown team setting: unknown/)
  invalid({ test: " " }, /Invalid team.test/)
  invalid({ reviewRounds: 0 }, /Invalid team.reviewRounds/)
  invalid({ queueLimit: 65 }, /Invalid team.queueLimit/)
  invalid({ merge: "always" }, /Invalid team.merge/)
  invalid({ target: "bad branch" }, /Invalid team.target/)
  invalid({ target: "feature/.x" }, /Invalid team.target/)
  invalid({ target: "feature/x.lock" }, /Invalid team.target/)
  invalid({ target: "a@{b" }, /Invalid team.target/)
  invalid({ concurrency: { "http://nowhere:1": 1 } }, /team.concurrency names http:\/\/nowhere:1/)
  invalid({ concurrency: { [ollama]: 17 } }, /Invalid team.concurrency/)
  invalid({ reconcile: { [ollama]: "slots" } }, /team.reconcile slots needs a llama.cpp destination/)
  invalid({ reconcile: { [destination]: "guess" } }, /Invalid team.reconcile/)
  const aliased = teamRegistry()
  aliased.providers.alias = { ...structuredClone(aliased.providers.ollama), baseURL: "http://127.0.0.1:11434/proxy/v1" }
  aliased.team = { concurrency: { [ollama]: 2, "http://127.0.0.1:11434/proxy": 3 } }
  assert.throws(() => validateRegistry(aliased), /team.concurrency gives one server .*127\.0\.0\.1:11434.* different values/)
})

test("bounds default to 2x and 8x steps with a 30 minute timeout, and lanes key physical slots", () => {
  const registry = teamRegistry()
  assert.deepEqual(agentBounds(registry.specialists["glm-coder"]), { modelRequests: 80, toolCalls: 320, timeoutMs: 1800000 })
  assert.deepEqual(agentBounds({ kind: "agent" }), { modelRequests: 64, toolCalls: 256, timeoutMs: TEAM_DEFAULTS.timeoutMs })
  assert.deepEqual(agentBounds({ kind: "agent", steps: 10, modelRequests: 5, toolCalls: 7, timeoutMs: 1000 }), { modelRequests: 5, toolCalls: 7, timeoutMs: 1000 })
  const lan = registry.providers.lan
  assert.equal(laneKey(lan, lan.models.glm), "192.168.231.21:8080#0")
  assert.equal(laneKey({ baseURL: "HTTP://Host.Example:11434/v1/" }, {}), "host.example:11434")
  assert.equal(laneKey({ baseURL: "http://192.168.231.21:8080/proxy/v1" }, { slot: 0 }), laneKey(lan, lan.models.glm), "another URL path to the same server is the same physical slot")
  assert.equal(laneKey({ baseURL: "https://example.com/api/v1" }, {}), "example.com:443")
  assert.deepEqual(teamPolicy(registry, lan), { destination: "http://192.168.231.21:8080", concurrency: 1, prefillLimit: 0, reconcile: "slots" })
  assert.equal(teamPolicy(registry, registry.providers.ollama).reconcile, "manual")
})

test("the roster lists enabled native agents with role, lane, shared lanes and profile, in name order", () => {
  const registry = teamRegistry()
  const roster = teamRoster(registry)
  assert.deepEqual(roster.map((entry) => [entry.name, entry.role, entry.slot, entry.mainLane]), [["code-review", "reviewer", 1, false], ["glm-coder", "coder", 2, false]])
  assert.equal(roster[1].profile, "TypeScript backend specialist")
  assert.equal(roster[0].profile, registry.specialists["code-review"].description)
  registry.specialists["second-coder"] = { kind: "agent", role: "coder", enabled: true, model: registry.specialists["glm-coder"].model, profile: "Tests" }
  const shared = teamRoster(registry)
  assert.deepEqual(shared.find((entry) => entry.name === "glm-coder").sharesLaneWith, ["second-coder"])
})

test("agents sharing a server without slots are told how many run at once; a slot runs them one at a time", () => {
  const registry = teamRegistry()
  registry.providers.workers = { kind: "openai-compatible", baseURL: "http://192.168.231.21:8002/v1", models: { worker: { id: "pennyroyal", tools: true, context: 262144, contextMode: "manual" } } }
  registry.specialists["coder-e"] = { kind: "agent", role: "coder", enabled: true, model: "workers/worker" }
  registry.specialists["review-b"] = { kind: "agent", role: "reviewer", enabled: true, model: "workers/worker" }
  registry.specialists["second-coder"] = { kind: "agent", role: "coder", enabled: true, model: registry.specialists["glm-coder"].model }
  registry.team = { ...registry.team, concurrency: { [serverKey("http://192.168.231.21:8002/v1")]: 4 } }
  const lines = renderTeam(registry).join("\n")
  assert.match(lines, /- coder-e: coder · workers\/worker on 192\.168\.231\.21:8002 \(shares its server with review-b; up to 4 run at once\)/)
  assert.match(lines, /- glm-coder: coder · lan\/glm-coder-slot-2 on 192\.168\.231\.21:8080 slot 2 \(shares its slot with second-coder; they run one at a time\)/)
  registry.team.concurrency = {}
  assert.match(renderTeam(registry).join("\n"), /coder-e: .*\(shares its server with review-b; they run one at a time\)/, "an unconfigured server runs one at a time")
})

test("the coordinator's Team lines name each agent's role, model, server slot, shared lanes and profile", () => {
  const registry = teamRegistry()
  const lines = renderTeam(registry)
  assert.match(lines[0], /^Team \(from the registry at launch; later changes arrive as \[Team roster/)
  assert.match(lines.join("\n"), /- glm-coder: coder · lan\/glm-coder-slot-2 on 192\.168\.231\.21:8080 slot 2 · TypeScript backend specialist/)
  assert.match(lines.join("\n"), /- code-review: reviewer · lan\/code-review-slot-1 on 192\.168\.231\.21:8080 slot 1/)
  for (const item of Object.values(registry.specialists)) item.enabled = false
  assert.deepEqual(renderTeam(registry), [])
})

test("roster digests change with the team, and notices say what changed and when it applies", () => {
  const before = teamRoster(teamRegistry())
  const registry = teamRegistry()
  registry.specialists["glm-coder"].profile = "Frontend React"
  registry.specialists["new-coder"] = { kind: "agent", role: "coder", enabled: true, model: registry.specialists["glm-coder"].model, profile: "Tests first" }
  delete registry.specialists["code-review"]
  const after = teamRoster(registry)
  assert.equal(rosterDigest(before), rosterDigest(teamRoster(teamRegistry())))
  assert.notEqual(rosterDigest(before), rosterDigest(after))
  const diff = diffRoster(before, after)
  assert.deepEqual([diff.added.map((entry) => entry.name), diff.removed, diff.changed.map((item) => [item.entry.name, item.fields])],
    [["new-coder"], ["code-review"], [["glm-coder", ["profile", "sharesLaneWith"]]]])
  const notice = rosterNotice(3, diff)
  assert.match(notice, /^\[Team roster v3: added new-coder \(coder · lan\/glm-coder-slot-2 on 192\.168\.231\.21:8080 slot 2 \(shares its slot with glm-coder; they run one at a time\) · Tests first; usable for new tasks\); removed code-review; changed glm-coder \(profile, sharesLaneWith\) to coder · lan\/glm-coder-slot-2 on 192\.168\.231\.21:8080 slot 2 \(shares its slot with new-coder; they run one at a time\) · Frontend React; applies for new tasks\./)
  assert.match(notice, /Running tasks keep the settings they started with\. This note supersedes the launch roster in your instructions\.\]$/)
  const moved = teamRegistry()
  moved.providers.alt = { ...structuredClone(moved.providers.lan), baseURL: "http://192.168.231.21:8080/alt/v1" }
  moved.specialists["glm-coder"].model = "alt/glm-coder-slot-2"
  const pathOnly = diffRoster(teamRoster(teamRegistry()), teamRoster(moved))
  assert.deepEqual(pathOnly.changed.map((item) => [item.entry.name, item.fields]), [["glm-coder", ["reference", "destination"]]], "a destination change is announced, never an empty note")
  const reviewer = rosterNotice(4, { added: [{ name: "r", role: "reviewer", reference: "a/b", destination: "http://h:1", slot: null, profile: "" }], removed: [], changed: [] })
  assert.match(reviewer, /added r \(reviewer · a\/b on h:1; usable once the team is idle\)/)
})

test("freezeTask snapshots an enabled coder: model, provider, profile, permissions, bounds and team policy", () => {
  const registry = teamRegistry()
  registry.specialists["glm-coder"].paths = ["src/api/**", "test/api/**"]
  registry.specialists["glm-coder"].bash = ["npm test*"]
  registry.team = { worktreeSetup: "npm ci", test: "npm test", reviewRounds: 2 }
  const snapshot = freezeTask(registry, "glm-coder", { paths: ["src/api/accounts/**"] })
  assert.equal(snapshot.version, 1)
  assert.equal(snapshot.agent, "glm-coder")
  assert.equal(snapshot.role, "coder")
  assert.equal(snapshot.model.reference, "lan/glm-coder-slot-2")
  assert.equal(snapshot.model.upstreamID, "/weights/glm.gguf")
  assert.deepEqual(Object.keys(snapshot.model.provider.models), ["glm-coder-slot-2"])
  assert.equal(snapshot.model.provider.models["glm-coder-slot-2"].slot, 2)
  assert.equal(snapshot.model.lane, "192.168.231.21:8080#2")
  assert.equal(snapshot.profile, "TypeScript backend specialist")
  assert.deepEqual(snapshot.permission, { maximumPaths: ["src/api/**", "test/api/**"], taskPaths: ["src/api/accounts/**"], bash: ["npm test*"] })
  // A coder has no time limit by default: time alone never stops it (src/team-watch.js supervises it).
  assert.deepEqual(snapshot.bounds, { modelRequests: 80, toolCalls: 320, timeoutMs: 2147483647, timeLimited: false, steps: 40, setupTimeoutMs: 600000 })
  // The agent's --timeout-ms, when the user sets one, is the coder's time window; team maxTaskMinutes the task's time limit.
  registry.specialists["glm-coder"].timeoutMs = 1200000
  assert.deepEqual(freezeTask(registry, "glm-coder").bounds, { modelRequests: 80, toolCalls: 320, timeoutMs: 2147483647, windowMs: 1200000, timeLimited: true, steps: 40, setupTimeoutMs: 600000 })
  registry.team = { ...registry.team, maxTaskMinutes: 180 }
  assert.deepEqual(freezeTask(registry, "glm-coder").bounds, { modelRequests: 80, toolCalls: 320, timeoutMs: 10800000, windowMs: 1200000, timeLimited: true, steps: 40, setupTimeoutMs: 600000 })
  delete registry.specialists["glm-coder"].timeoutMs
  assert.deepEqual(freezeTask(registry, "glm-coder").bounds, { modelRequests: 80, toolCalls: 320, timeoutMs: 10800000, timeLimited: true, steps: 40, setupTimeoutMs: 600000 })
  registry.team = { worktreeSetup: "npm ci", test: "npm test", reviewRounds: 2 }
  assert.deepEqual(snapshot.team, { setup: "npm ci", artifacts: [], test: "npm test", reviewRounds: 2, rebaseReview: "changed", queueLimit: 8, merge: "auto", target: null, testConcurrency: 1, concurrency: 1, prefillLimit: 0, reconcile: "slots" })
  assert.match(snapshot.rosterDigest, /^[0-9a-f]{16}$/)
  // The snapshot is a copy: later registry edits cannot change a running task.
  registry.providers.lan.models["glm-coder-slot-2"].slot = 1
  assert.equal(snapshot.model.provider.models["glm-coder-slot-2"].slot, 2)
})

test("freezeTask refuses reviewers, disabled agents, the coordinator's lane and invalid task paths", () => {
  const registry = teamRegistry()
  assert.throws(() => freezeTask(registry, "code-review"), /code-review is not an enabled coder/)
  assert.throws(() => freezeTask(registry, "missing"), /missing is not an enabled coder/)
  const disabled = teamRegistry()
  disabled.specialists["glm-coder"].enabled = false
  assert.throws(() => freezeTask(disabled, "glm-coder"), /not an enabled coder/)
  const onMain = teamRegistry()
  onMain.specialists["glm-coder"].model = onMain.main
  assert.throws(() => freezeTask(onMain, "glm-coder"), /would run on the coordinator's lane/)
  const proxied = teamRegistry()
  proxied.providers.proxy = { ...structuredClone(proxied.providers.lan), baseURL: "http://192.168.231.21:8080/proxy/v1" }
  proxied.specialists["glm-coder"].model = "proxy/glm"
  assert.throws(() => freezeTask(proxied, "glm-coder"), /would run on the coordinator's lane 192\.168\.231\.21:8080#0/)
  assert.throws(() => freezeTask(registry, "glm-coder", { paths: ["../x"] }), /Invalid task paths/)
  assert.equal(freezeTask(registry, "glm-coder").permission.taskPaths, null)
})

test("the coordinator is told to split implementation work across its coders, only when it has any", async () => {
  const { buildConfig } = await import("../src/config.js")
  const registry = teamRegistry()
  const prompt = (value) => buildConfig(value, "/tmp/registry.json", "/tmp").agent.nurel.prompt
  const delegating = prompt(registry)
  assert.match(delegating, /Implementation work belongs to the coders/)
  assert.match(delegating, /split it into tasks that own separate files or directories, and assign each to a coder instead of writing the code yourself/)
  assert.match(delegating, /Start the independent tasks a request needs in the same turn within the limit so they run in parallel/)
  assert.match(delegating, /Keep work that shares files in one task/)
  const reviewersOnly = teamRegistry()
  for (const [, item] of Object.entries(reviewersOnly.specialists)) if (agentRole(item) === "coder") item.enabled = false
  assert.doesNotMatch(prompt(reviewersOnly), /Implementation work belongs to the coders/, "a reviewer-only harness is unchanged")
})

test("the coordinator names its code reviewer, and NurelCode picks among several for each submission", async () => {
  const { buildConfig } = await import("../src/config.js")
  const prompt = (value) => buildConfig(value, "/tmp/registry.json", "/tmp").agent.nurel.prompt
  const single = teamRegistry()
  const reviewers = Object.entries(single.specialists).filter(([, item]) => item.kind === "agent" && item.enabled && agentRole(item) === "reviewer").map(([id]) => id)
  assert.match(prompt(single), new RegExp(`Coding-task reviews go to ${reviewers[0]}\\.`))
  const several = teamRegistry()
  several.specialists["second-review"] = { ...several.specialists[reviewers[0]], description: "second reviewer" }
  const text = prompt(several)
  assert.match(text, /Coding-task reviews go to your code reviewers \(.*second-review.*\); NurelCode picks one with room for each submission\./)
})

test("reviewer guidance names only reviewers the team runs, never one left out for sharing main's lane", async () => {
  const { buildConfig } = await import("../src/config.js")
  const prompt = (value) => buildConfig(value, "/tmp/registry.json", "/tmp").agent.nurel.prompt
  const mixed = teamRegistry()
  const lan = mixed.providers.lan
  const [reviewer] = Object.entries(mixed.specialists).find(([, item]) => item.kind === "agent" && item.enabled && agentRole(item) === "reviewer")
  lan.models["valid-slot-2"] = { ...lan.models[mixed.specialists[reviewer].model.split("/")[1]], slot: 2 }
  mixed.specialists["valid-review"] = { ...mixed.specialists[reviewer], model: "lan/valid-slot-2", description: "valid reviewer" }
  mixed.specialists[reviewer].model = mixed.main
  assert.match(prompt(mixed), /Coding-task reviews go to valid-review\./)
  assert.doesNotMatch(prompt(mixed), new RegExp(`code reviewers \\(.*${reviewer}`))
  const none = teamRegistry()
  const [only] = Object.entries(none.specialists).find(([, item]) => item.kind === "agent" && item.enabled && agentRole(item) === "reviewer")
  none.specialists[only].model = none.main
  assert.doesNotMatch(prompt(none), /Coding-task reviews go to/)
})

test("offered coordinator lanes exclude worker slots and ambiguous unpinned worker servers", async () => {
  const { buildConfig } = await import("../src/config.js")
  const registry = teamRegistry()
  const provider = registry.providers.lan
  provider.models.alternate = { ...provider.models.glm, offered: true, id: "alternate-main" }
  provider.models.worker = { ...provider.models["code-review-slot-1"], offered: true }
  provider.models.unpinned = { ...provider.models.glm, offered: true }
  delete provider.models.unpinned.slot
  registry.providers.cloud = { kind: "openrouter", baseURL: "https://cloud.invalid/api/v1", apiKeyEnv: "CLOUD_KEY", models: {
    alternate: { id: "vendor/model", tools: true, context: 32768, offered: true },
  } }
  const lanes = (env) => buildConfig(registry, "/tmp/registry.json", "/tmp", env).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1].lanes
  assert.deepEqual(lanes({ CLOUD_KEY: "fixture-key" }).map((lane) => [lane.reference, lane.main, lane.coordinator]), [
    [registry.main, true, true], ["lan/alternate", false, true], ["cloud/alternate", false, true],
  ])
  assert.deepEqual(lanes({}).map((lane) => lane.reference), [registry.main, "lan/alternate"])
})

test("a destination's preference is read from team.prefer, 0 by default", () => {
  const provider = (baseURL) => ({ baseURL, models: { worker: { id: "qwen", context: 262144 } } })
  const registry = { providers: { fast: provider("http://192.168.231.21:8002/v1"), pool: provider("http://192.168.231.26:8082/v1") }, specialists: {},
    team: { prefer: { "http://192.168.231.21:8002": 10 } } }
  assert.equal(preferenceOf(registry, registry.providers.fast), 10)
  assert.equal(preferenceOf(registry, registry.providers.pool), 0)
})

test("team set --prefer stores a destination's preference and default removes it", () => {
  const registry = teamRegistry()
  const destination = serverKey(registry.providers.lan.baseURL)
  const preferred = updateTeam(registry, { prefer: [`${registry.providers.lan.baseURL}=10`] })
  assert.equal(preferred.team.prefer[destination], 10)
  assert.match(teamReport(preferred), /prefer 10/)
  assert.equal(updateTeam(preferred, { prefer: [`${registry.providers.lan.baseURL}=default`] }).team?.prefer, undefined)
  assert.throws(() => validateRegistry(updateTeam(registry, { prefer: [`${registry.providers.lan.baseURL}=101`] })), /prefer/)
})

test("workspace test concurrency validates, freezes, reports and resets", () => {
  const registry = teamRegistry()
  const changed = validateRegistry(updateTeam(registry, { "test-concurrency": "2" }))
  assert.equal(changed.team.testConcurrency, 2)
  assert.equal(freezeTask(changed, "glm-coder").team.testConcurrency, 2)
  assert.match(teamReport(changed), /Concurrent test gates: 2/)
  assert.equal(updateTeam(changed, { "test-concurrency": "default" }).team?.testConcurrency, undefined)
  assert.equal(freezeTask(registry, "glm-coder").team.testConcurrency, 1)
  for (const value of ["0", "17", "1.5", "no"])
    assert.throws(() => validateRegistry(updateTeam(registry, { "test-concurrency": value })), /testConcurrency/)
})

test("placement treats a pinned lane as capacity one even with a wider destination policy", () => {
  const registry = teamRegistry()
  registry.providers.spill = { kind: "openai-compatible", baseURL: "http://spill.invalid:8091/v1", models: { worker: { id: "fixture", tools: true, context: 262144 } } }
  registry.specialists["spill-coder"] = { ...registry.specialists["glm-coder"], model: "spill/worker" }
  registry.team = { ...registry.team, concurrency: { [serverKey(registry.providers.lan.baseURL)]: 6 }, prefer: { [serverKey(registry.providers.lan.baseURL)]: 100 } }
  validateRegistry(registry)
  const load = new Map([[freezeTask(registry, "glm-coder").model.lane, 1]])
  assert.deepEqual(placements(registry, { agents: ["glm-coder", "spill-coder"], load }).map((option) => option.agent), ["spill-coder", "glm-coder"])
})

test("a new task's paths overlap active tasks that may edit the same files, never unrelated or unbounded ones", () => {
  const task = (id, taskPaths) => ({ id, agent: `coder-${id}`, title: `Task ${id}`, snapshot: { permission: { taskPaths } } })
  const active = [task("a", ["client/src/**"]), task("b", ["server/**"]), task("c", null), task("d", ["client/src/ui/hud.ts"]), task("e", ["./client/src/main.ts"])]
  assert.deepEqual(pathOverlaps(["client/src/main.ts", "client/src/ui/**"], active).map((item) => [item.task, item.paths]),
    [["a", ["client/src/**"]], ["d", ["client/src/ui/hud.ts"]], ["e", ["./client/src/main.ts"]]], "a folder above, a file below and the same file")
  assert.deepEqual(pathOverlaps(["client/src-legacy/**"], active), [], "a sibling folder with a common prefix is not the same folder")
  assert.deepEqual(pathOverlaps(undefined, active), [], "a task without paths says nothing")
  assert.deepEqual(pathOverlaps(["**"], [task("x", ["docs/a.md"])]).map((item) => item.task), ["x"], "a whole-repo pattern covers everything")
  assert.equal(pathOverlaps(["src/main*.ts"], [task("m", ["src/main.ts"])]).length, 1, "a wildcard inside a name covers files that start with it")
  assert.equal(pathOverlaps(["src/api-??.js"], [task("v", ["src/api-v2.js"])]).length, 1)
  assert.equal(pathOverlaps(["src/api/**"], [task("p", ["src/apical/x.ts"])]).length, 0, "a folder name still needs its slash boundary")
  assert.equal(pathOverlaps(["src/api"], [task("q", ["src/apical"])]).length, 0)
})

test("a task started while the Godot plugin is ready freezes that its gate checks Godot; one started without it keeps the snapshot it always had", () => {
  const registry = teamRegistry()
  assert.equal(freezeTask(registry, "glm-coder", { godot: true }).team.godot, true)
  assert.equal(Object.hasOwn(freezeTask(registry, "glm-coder").team, "godot"), false)
})

test("request cap settings default to investigation 4 / adaptive build / explicit investigation + human-message build, and reject invalid values", async () => {
  const { requestCapSettings } = await import("../src/team-config.js")
  const registry = teamRegistry()
  registry.specialists["coder-2"] = { ...structuredClone(registry.specialists["glm-coder"]) }
  assert.deepEqual(requestCapSettings(registry), {
    investigationTaskLimit: 4,
    buildTaskLimit: 4,
    adaptiveBuild: true,
    adaptiveGoal: true,
    refill: { investigation: "explicit", build: "human-message" },
  })
  for (const team of [{ investigationTaskLimit: 4 }, { buildTaskLimit: 4 }, { requestTaskRefill: { investigation: "explicit" } }])
    assert.equal(requestCapSettings({ ...registry, team }).adaptiveGoal, undefined)
  registry.team = { ...registry.team, investigationTaskLimit: 6, buildTaskLimit: 10, requestTaskRefill: "explicit" }
  validateRegistry(registry)
  assert.deepEqual(requestCapSettings(registry), {
    investigationTaskLimit: 6,
    buildTaskLimit: 10,
    refill: { investigation: "explicit", build: "explicit" },
  })
  registry.team = { ...registry.team, requestTaskRefill: { investigation: "human-message", build: "explicit" } }
  validateRegistry(registry)
  assert.deepEqual(requestCapSettings(registry).refill, { investigation: "human-message", build: "explicit" })
  for (const bad of [{ investigationTaskLimit: 0 }, { buildTaskLimit: 101 }, { requestTaskRefill: "auto" }, { requestTaskRefill: { investigation: "auto" } }, { requestTaskRefill: { extra: "explicit" } }]) {
    const invalid = teamRegistry()
    invalid.team = { ...invalid.team, ...bad }
    assert.throws(() => validateRegistry(invalid), /Invalid team\.(investigationTaskLimit|buildTaskLimit|requestTaskRefill)|team\.requestTaskRefill/)
  }
})
