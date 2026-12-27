import { test } from "node:test"
import assert from "node:assert/strict"
import { buildConfig } from "../src/config.js"
import { ALLOW_ALL_MARKER, ALLOW_ALL_NOTICE } from "../src/allow-all.js"

// Main on its own server, a coder, a code reviewer and a chat agent each on another, and a council
// with a member forked from main and one starting cold.
function registry() {
  return { version: 1, main: "lan/glm",
    providers: {
      lan: { kind: "openai-compatible", baseURL: "http://192.168.231.21:8080/v1", models: { glm: { id: "glm", tools: true, context: 32768 } } },
      local: { kind: "openai-compatible", baseURL: "http://127.0.0.1:9101/v1", models: { second: { id: "second", tools: true, context: 32768 } } },
      work: { kind: "openai-compatible", baseURL: "http://127.0.0.1:9102/v1", models: { coder: { id: "coder", tools: true, context: 32768 } } },
      rev: { kind: "openai-compatible", baseURL: "http://127.0.0.1:9103/v1", models: { review: { id: "review", tools: true, context: 32768 } } },
    },
    specialists: {
      coder: { kind: "agent", role: "coder", enabled: true, model: "work/coder", description: "Coder", profile: "General implementation", paths: ["src/**"], bash: ["npm test"] },
      "code-review": { kind: "agent", role: "reviewer", enabled: true, background: true, model: "rev/review", description: "Reviewer" },
      thinker: { kind: "agent", role: "primary", enabled: true, model: "local/second", description: "Chat" },
    },
    council: { members: { skeptic: { enabled: true, description: "Skeptic", model: "lan/glm", forkContext: true }, glimmer: { enabled: true, description: "Other", model: "local/second" } } } }
}

const build = (launch) => buildConfig(registry(), "/work/.nurel/workflow.json", "/work", { HOME: "/home/user" }, new Set(), launch)
const pluginOptions = (config, name) => config.plugin.find(([url]) => url.endsWith(`/${name}`))[1]

test("allow-all turns each of main's asks into an allow and changes no other agent's permission", () => {
  const plain = build()
  const all = build({ allowAll: true })
  const before = plain.agent.nurel.permission
  const after = all.agent.nurel.permission
  assert.equal(before.external_directory["*"], "ask")
  assert.equal(before.bash["sudo *"], "ask")
  assert.equal(before.browser_install, "ask")
  assert.equal(after.external_directory["*"], "allow")
  assert.equal(after.external_directory["/tmp/*"], "allow")
  assert.deepEqual(Object.entries(after.bash).filter(([, action]) => action !== "allow"), [], "sudo, system-wide installs and git init")
  assert.deepEqual([after.browser_install, after.git_init], ["allow", "allow"], "NurelCode's own tool asks pass for main")
  assert.deepEqual(after.read, { "*": "allow", "*.env": "allow", "*.env.*": "allow", "*.env.example": "allow" }, "the runtime's environment-file asks too")
  assert.deepEqual(after.task, before.task, "a refusal stays a refusal")
  assert.equal(after.doom_loop, undefined, "the runtime's repeated-call check stays")
  // Coders' team options, reviewers, chat agents, the council and the global permission are byte-identical:
  // only main's permission and the launch's own record of the choice differ.
  const rest = (config) => {
    const copy = structuredClone(config)
    delete copy.agent.nurel.permission
    delete pluginOptions(copy, "live-config-plugin.js").launch.allowAll
    delete pluginOptions(copy, "council-plugin.js").forkAsks
    return JSON.stringify(copy)
  }
  assert.equal(rest(all), rest(plain))
  for (const name of ["council", "code-review", "thinker"]) assert.equal(JSON.stringify(all.agent[name]), JSON.stringify(plain.agent[name]), name)
  // A chat agent asks where main asks, before and under allow-all (test/headless-deny-runtime.test.js proves the runtime asks).
  assert.deepEqual(all.agent.thinker.permission.bash, before.bash)
  for (const name of ["team-plugin.js", "team-actors-plugin.js"]) assert.equal(JSON.stringify(pluginOptions(all, name)), JSON.stringify(pluginOptions(plain, name)), name)
  assert.deepEqual(all.permission, { browser_install: "ask", git_init: "ask", testing_commands: "ask", coder_system_commands: "ask" }, "the global asks stay for whichever other agent asks")
  assert.equal(after.coder_system_commands, "allow", "main grants a coder system commands without a prompt")
  assert.equal(pluginOptions(all, "live-config-plugin.js").launch.allowAll, true, "a reload repeats it")
  assert.equal(pluginOptions(plain, "council-plugin.js").forkAsks, undefined)
})

test("a council fork, which runs as main's agent, keeps main's asks under allow-all", () => {
  const plain = build().agent.nurel.permission
  const asks = pluginOptions(build({ allowAll: true }), "council-plugin.js").forkAsks
  const rules = (name) => asks.filter((rule) => rule.permission === name).map((rule) => [rule.pattern, rule.action])
  // Whole entries, so the allows after an ask still apply, then the runtime's own allowance for its saved tool output,
  // in NurelCode's own data folder (a home with no shared one to bring along).
  assert.deepEqual(rules("external_directory"), [...Object.entries(plain.external_directory), ["/home/user/.local/share/nurelcode/runtime/opencode/tool-output/*", "allow"]])
  assert.deepEqual(rules("bash"), Object.entries(plain.bash))
  assert.deepEqual(rules("read"), [["*", "allow"], ["*.env", "ask"], ["*.env.*", "ask"], ["*.env.example", "allow"]])
  assert.deepEqual([rules("browser_install"), rules("git_init")], [[["*", "ask"]], [["*", "ask"]]])
  assert.deepEqual(rules("task"), [], "nothing that does not ask")
})

test("the launch notice and the marker say what allow-all does", () => {
  assert.equal(ALLOW_ALL_NOTICE, "Allow-all: main runs without permission prompts this session (coders keep their limits)")
  assert.equal(ALLOW_ALL_MARKER, "allow-all")
})
