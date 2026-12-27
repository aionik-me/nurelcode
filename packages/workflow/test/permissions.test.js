import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, realpath, rename, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { ALWAYS_ASK, clearLevels, permissionsFile, projectLevel, promptless, savedLevels, setProjectLevel } from "../src/permissions.js"
import { PERMISSION_TABLE, permissionsCommand, permissionsText, skipConfirmation } from "../src/permissions-command.js"
import { SKIP_NOTICE } from "../src/allow-all.js"
import { removeLast } from "./fixtures/remove-last.js"

// A user's state folder and two project folders of their own.
async function folders(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-permissions-")))
  removeLast(t, root)
  for (const folder of ["state", "project", "other"]) await mkdir(path.join(root, folder))
  return { root, env: { HOME: path.join(root, "home"), XDG_STATE_HOME: path.join(root, "state") }, project: path.join(root, "project"), other: path.join(root, "other") }
}

function registry() {
  return { version: 1, main: "lan/glm", compaction: { auto: true, prune: false },
    providers: { lan: { kind: "openai-compatible", baseURL: "http://127.0.0.1:9101/v1", models: { glm: { id: "glm", tools: true, context: 32768 } } },
      work: { kind: "openai-compatible", baseURL: "http://127.0.0.1:9102/v1", models: { coder: { id: "coder", tools: true, context: 32768 } } } },
    specialists: {
      coder: { kind: "agent", role: "coder", enabled: true, model: "work/coder", description: "Coder" },
      thinker: { kind: "agent", role: "primary", enabled: true, model: "lan/glm", description: "Chat" },
      helper: { kind: "agent", enabled: true, model: "lan/glm", description: "Helper" },
    } }
}
const build = (launch) => buildConfig(registry(), "/work/.nurel/workflow.json", "/work", { HOME: "/home/user" }, new Set(), launch)

test("the level is the user's, per folder by its real path, outside the project; a move or rename starts asking again", async (t) => {
  const { root, env, project, other } = await folders(t)
  assert.equal(await projectLevel(project, env), "ask", "the default")
  await symlink(project, path.join(root, "link"))
  assert.equal(await setProjectLevel(path.join(root, "link"), "skip", env), project, "a link names the folder it leads to")
  assert.equal(await projectLevel(project, env), "skip")
  assert.equal(await projectLevel(other, env), "ask", "only that folder")
  assert.equal(path.dirname(permissionsFile(env)), path.join(root, "state", "nurelcode"), "kept in the user's state folder, never in the project")
  assert.deepEqual(Object.keys(JSON.parse(await readFile(permissionsFile(env), "utf8"))), [project])
  // Nothing the project holds turns it on: no file of its is read.
  await mkdir(path.join(other, ".nurel"))
  await writeFile(path.join(other, ".nurel", "permissions.json"), JSON.stringify({ [other]: { level: "skip" } }))
  assert.equal(await projectLevel(other, env), "ask")
  await rename(project, path.join(root, "moved"))
  assert.equal(await projectLevel(path.join(root, "moved"), env), "ask", "a moved folder asks again")
  assert.deepEqual((await savedLevels(env)).map((item) => [item.folder, item.level, item.exists]), [[project, "skip", false]], "the old entry is listed, its folder gone")
  await setProjectLevel(other, "skip", env)
  assert.equal(await clearLevels(env), 2)
  assert.deepEqual(await savedLevels(env), [])
  await assert.rejects(setProjectLevel(other, "all", env), /Unknown permission level all/)
})

test("skipping turns main's and the chat agents' asks into allows, keeps every deny and the always-asks, and changes nothing else", () => {
  const plain = build()
  const skipped = build({ skip: true })
  const main = skipped.agent.nurel.permission
  assert.deepEqual(Object.entries(main).flatMap(([name, value]) => typeof value === "string" ? [[name, value]] : Object.entries(value).map(([pattern, action]) => [`${name} ${pattern}`, action]))
    .filter(([, action]) => action === "ask"), ALWAYS_ASK.map((name) => [name, "ask"]), "only the always-asks ask")
  assert.equal(Object.keys(main).at(-1), ALWAYS_ASK.at(-1), "last, so it wins over the rules before it")
  assert.deepEqual(main.task, plain.agent.nurel.permission.task, "a deny stays a deny")
  assert.deepEqual(main, build({ allowAll: true }).agent.nurel.permission, "main as under allow-all")
  const chat = skipped.agent.thinker.permission
  assert.deepEqual([chat.bash["sudo *"], chat.external_directory["*"], chat.read["*.env"], chat.browser_install, chat.git_init, chat.testing_commands], ["allow", "allow", "allow", "allow", "allow", "ask"])
  assert.deepEqual(chat.task, plain.agent.thinker.permission.task)
  for (const name of ["helper", "council"]) assert.deepEqual(skipped.agent[name], plain.agent[name], `${name} keeps its limits`)
  assert.deepEqual(skipped.permission, plain.permission, "the global asks stay for every other agent")
  const options = (config, name) => config.plugin.find(([url]) => url.endsWith(`/${name}`))[1]
  for (const name of ["team-plugin.js", "production-plugin.js", "path-guard-plugin.js"]) assert.deepEqual(options(skipped, name), options(plain, name), `${name}: coders, reviewers and the production guard are unchanged`)
  assert.equal(options(skipped, "live-config-plugin.js").launch.skip, true, "a reload repeats it")
  assert.ok(options(skipped, "council-plugin.js").forkAsks.some((rule) => rule.permission === "bash" && rule.pattern === "sudo *" && rule.action === "ask"), "a council fork keeps main's asks")
})

test("promptless leaves allows and denies and makes each always-ask an ask whatever it was", () => {
  assert.deepEqual(promptless({ bash: { "*": "allow", "sudo *": "ask", "rm *": "deny" }, edit: "ask", testing_commands: "allow" }),
    { bash: { "*": "allow", "sudo *": "allow", "rm *": "deny" }, edit: "allow", testing_commands: "ask" })
})

test("nurelcode permissions shows the table, and turning prompts off needs the user's own confirmation", async (t) => {
  const { env, project } = await folders(t)
  const run = (args, values = {}, io = {}, extra = {}) => permissionsCommand({ workspace: project, registry: registry(), env: { ...env, ...extra }, io }, ["permissions", ...args], values)
  const shown = await run([])
  assert.match(shown, /prompts: ask \(the default/)
  for (const who of ["main", "chat agents", "read-only agents", "council members", "coders", "reviewers"]) assert.match(shown, new RegExp(`^${who} `, "m"), who)
  assert.match(shown, /always allows it and every call matching its pattern .* for every agent in this project until NurelCode restarts/)
  // Without a terminal: --yes, never an agent's command.
  await assert.rejects(run(["skip", "on"]), /needs your confirmation, and there is no terminal .* --yes/)
  await assert.rejects(run(["skip", "on"], { yes: true }, {}, { OPENCODE: "1" }), /not from an agent's command/)
  await assert.rejects(run(["skip", "on"], { yes: true }, {}, { OPENCODE_PID: "123" }), /not from an agent's command/)
  assert.equal(await projectLevel(project, env), "ask")
  // In a terminal: the confirmation says what it means, and only "yes" turns prompts off.
  const questions = []
  assert.match(await run(["skip", "on"], {}, { ask: async (question) => { questions.push(question); return "y" } }), /Nothing changed/)
  assert.equal(questions[0], `${skipConfirmation(project)}\nType yes to turn prompts off: `)
  assert.equal(await projectLevel(project, env), "ask")
  assert.match(await run(["skip", "on"], {}, { ask: async () => "yes" }), /skipped in .* from its next launch/)
  assert.equal(await projectLevel(project, env), "skip")
  assert.match(await run([]), /prompts: skipped/)
  assert.match(await run(["list"]), new RegExp(project.replaceAll("/", "\\/")))
  assert.match(await run(["skip", "off"]), /back on/)
  assert.equal(await projectLevel(project, env), "ask")
  await run(["skip", "on"], { yes: true })
  assert.match(await run(["clear"]), /1 project\(s\) back to asking/)
  await assert.rejects(run(["skip", "maybe"]), /Use permissions/)
})

test("the confirmation and the launch notice say plainly what skipping does and never covers", () => {
  const text = skipConfirmation("/work")
  for (const phrase of ["Skip permission prompts in /work?", "sudo and system-wide installs", "outside this folder", ".env files", "denies stay denies", "coders and reviewers keep",
    "production steps still need", ".nurel/testing.json's commands still wait", "lessons a repository brings still wait for your acceptance", "moving or renaming the folder turns it off", "nurelcode permissions skip off"]) assert.ok(text.includes(phrase), phrase)
  assert.match(SKIP_NOTICE, /Permission prompts are off in this project, as you saved/)
  // The table's skipped column matches what a skip builds: main's skippable asks allow, the always-asks ask.
  assert.deepEqual(PERMISSION_TABLE.filter((row) => row.action === "ask" && row.skip).map((row) => row.skip), ["allow", "allow", "allow", "allow", "ask (always)", "allow", "allow"])
  assert.doesNotMatch(permissionsText({ workspace: "/work", registry: { specialists: {} }, level: "ask" }), /^coders /m, "only the kinds the project runs")
})
