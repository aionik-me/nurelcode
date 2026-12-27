import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { fileURLToPath } from "node:url"
import { loadRegistry } from "../src/registry.js"
import { buildConfig } from "../src/config.js"
import { newRegistry, addEndpoint } from "../src/endpoint-setup.js"
import { connectModels } from "../src/nurel-connect.js"
import { withNewAgent } from "../src/agent-admin.js"
import { councilMembers } from "../src/council-config.js"
import { DEFAULT_COUNCIL, proposeCouncil, withProposedCouncil } from "../src/council-defaults.js"
import { teamCount, chooseTeam, withTeam, chooseCouncil, teamSummary, teamChanges, pinnedMainProblem } from "../src/setup-team.js"
import { selectModel } from "../src/agents.js"
import { RUNTIME } from "../src/engine/index.js"
import { KEY, sample, provider, changed, fakeGateway, folder } from "./fixtures/nurel-gateway.js"

const roles = (doc = sample) => Object.fromEntries(connectModels(doc).filter((entry) => entry.model.gateway.role).map((entry) => [entry.model.gateway.role, entry.model]))
const onGateway = async (doc = sample) => addEndpoint(await newRegistry(), { provider: provider(), doc, main: "@main" }).registry
// A terminal's answers, one per question, and what the step wrote around them.
const terminal = (answers) => {
  const seen = { questions: [], written: "" }
  return { seen, ask: async (question) => { seen.questions.push(question); return answers.shift() ?? "" }, write: (text) => { seen.written += text } }
}
const enabled = (registry, role) => Object.entries(registry.specialists).filter(([, item]) => item.kind === "agent" && (item.role ?? "reviewer") === role && item.enabled).map(([name]) => name)

test("a team count is a number from 0 to 16; Enter takes the suggestion, y and n count code reviewers, anything else is asked again", () => {
  assert.deepEqual(["", "2", " 16 ", "none", "17", "-1", "two", "y", "1.5"].map((text) => teamCount(text, { suggested: 4 })), [4, 2, 16, 0, undefined, undefined, undefined, undefined, undefined])
  assert.deepEqual(["y", "Yes", "n", "NO", "2", "maybe"].map((text) => teamCount(text, { suggested: 1, yesNo: true })), [1, 1, 0, 0, 2, undefined], "2 code reviewers is 2, never no")
  assert.equal(teamCount("4", { suggested: 3, max: 3 }), undefined)
})

test("at a terminal the team step asks how many coders and code reviewers, names the ones already there and asks again on an answer it cannot read", async () => {
  const fresh = terminal(["abc", "3", "2"])
  assert.deepEqual(await chooseTeam({ registry: await newRegistry(), roles: roles(), ask: fresh.ask, write: fresh.write }), { coders: 3, reviewers: 2 })
  assert.deepEqual(fresh.seen.questions, ["How many coders? [4, 0 for none] ", "How many coders? [4, 0 for none] ", "How many code reviewers? [1, 0 for none] "])
  assert.match(fresh.seen.written, /^Coders write code, each in its own git worktree\. New ones go on @coder \(qwen36, 262,144 tokens, 8 parallel\)\.\nType a number from 0 to 16\.\n/)
  assert.match(fresh.seen.written, /Code reviewers read each coder's change before it merges\. New ones go on @reviewer \(ornith, 262,144 tokens, 4 parallel\)\.\n$/)
  const staffed = (await withTeam(await onGateway(), "nurel", { coders: 2, reviewers: 1 })).registry
  const again = terminal(["", "n"])
  assert.deepEqual(await chooseTeam({ registry: staffed, roles: roles(), ask: again.ask, write: again.write }), { coders: 2, reviewers: 0 })
  assert.deepEqual(again.seen.questions, ["How many coders in all? [2, 0 for none] ", "How many code reviewers in all? [1, 0 for none] "])
  assert.match(again.seen.written, /You have 2: coder-1, coder-2\./)
  assert.match(again.seen.written, /You have 1: code-review\./)
  // Flags answer without a terminal; neither leaves the team as it is.
  assert.deepEqual(await chooseTeam({ registry: staffed, roles: roles(), values: { coders: "1", reviewer: true } }), { coders: 1, reviewers: 1 })
  assert.deepEqual(await chooseTeam({ registry: staffed, roles: roles(), values: { reviewers: "0", reviewer: true } }), { coders: undefined, reviewers: 0 }, "--reviewers wins over --reviewer")
  assert.deepEqual(await chooseTeam({ registry: staffed, roles: roles() }), { coders: undefined, reviewers: undefined })
  await assert.rejects(chooseTeam({ registry: staffed, roles: roles(), values: { reviewers: "two" } }), /--reviewers takes 0 to 16; two is not that/)
  // A role without tool calling is not asked about.
  const silent = terminal([])
  assert.deepEqual(await chooseTeam({ registry: staffed, roles: { ...roles(), coder: { ...roles().coder, tools: false } }, ask: silent.ask, write: silent.write }), { coders: undefined, reviewers: 1 })
})

test("the team step leaves exactly the counts asked for: the example's code-review is one, fewer turns the last off, more turns idle ones on before adding", async () => {
  const base = await onGateway()
  const first = await withTeam(base, "nurel", { coders: 4, reviewers: 2 })
  assert.deepEqual([enabled(first.registry, "coder"), enabled(first.registry, "reviewer")], [["coder-1", "coder-2", "coder-3", "coder-4"], ["code-review", "reviewer"]])
  assert.equal(teamChanges(first.changed), "Coders: added coder-1, coder-2, coder-3, coder-4. Code reviewers: turned on code-review; added reviewer.")
  assert.equal(first.registry.specialists["code-review"].model, "nurel/reviewer")
  const fewer = await withTeam(first.registry, "nurel", { coders: 2, reviewers: 0 })
  assert.deepEqual([enabled(fewer.registry, "coder"), enabled(fewer.registry, "reviewer")], [["coder-1", "coder-2"], []])
  assert.ok(["coder-3", "coder-4", "code-review", "reviewer"].every((name) => fewer.registry.specialists[name]?.enabled === false), "turned off, never removed")
  assert.equal(teamChanges(fewer.changed), "Coders: turned off coder-3, coder-4 (Manage agents turns them on again). Code reviewers: turned off code-review, reviewer (Manage agents turns them on again).")
  const more = await withTeam(fewer.registry, "nurel", { coders: 5, reviewers: 1 })
  assert.deepEqual([enabled(more.registry, "coder"), enabled(more.registry, "reviewer")], [["coder-1", "coder-2", "coder-3", "coder-4", "coder-5"], ["code-review"]])
  assert.equal(teamChanges(more.changed), "Coders: turned on coder-3, coder-4; added coder-5. Code reviewers: turned on code-review.")
  assert.equal(teamChanges((await withTeam(more.registry, "nurel", { coders: 5 })).changed), "", "the same counts change nothing")
  // A reviewer already at work elsewhere counts: asking for one adds none on the gateway.
  const elsewhere = await withNewAgent(base, { name: "local-review", model: "nurel/pr-262k", description: "A reviewer the user added" })
  assert.deepEqual(enabled((await withTeam(elsewhere, "nurel", { reviewers: 1 })).registry, "reviewer"), ["local-review"])
  await assert.rejects(withTeam(await newRegistry(), undefined, { coders: 1 }), /No gateway is set up to put new coders on; add them in Manage agents/)
  buildConfig(more.registry, "/tmp/nurel-team/workflow.json", "/tmp/nurel-team", { NUREL_CONNECT_KEY: "placeholder" })
})

test("the council step shows the members and their models apart from the team, seats how many the answer says, and leaves a council already set up alone", async () => {
  const staffed = (await withTeam(await onGateway(changed({ pennyroyal: { state: "offline" } })), "nurel", { coders: 4, reviewers: 1 })).registry
  const picks = await proposeCouncil(staffed, {}, async () => { throw new TypeError("no other server") })
  const kept = terminal([""])
  assert.equal((await chooseCouncil({ registry: staffed, picks, ask: kept.ask, write: kept.write })).length, DEFAULT_COUNCIL.length)
  assert.equal(kept.seen.written, "The council deliberates on decisions when you or main ask with /council; it reviews no code. Its members, each at its model's most effort:\n"
    + "  skeptic     on pr-262k: Assumes the plan is wrong until evidence says otherwise.\n"
    + "  pragmatist  on pr-524k: Finds the simplest path that ships and holds up.\n"
    + "  inventor    on qwen36-a: Reframes the problem: one bold option and one safe one.\n")
  assert.deepEqual(kept.seen.questions, ["How many council members? [3, 0 for none; s: the first launch sets them up] "])
  const fewer = terminal(["five", "2"])
  assert.equal((await chooseCouncil({ registry: staffed, picks, ask: fewer.ask, write: fewer.write })).length, 2)
  assert.match(fewer.seen.written, /Type a number from 0 to 3, or s\.\n$/)
  assert.deepEqual(await chooseCouncil({ registry: staffed, picks, ask: terminal(["0"]).ask, write: () => {} }), [])
  assert.equal(await chooseCouncil({ registry: staffed, picks, ask: terminal(["s"]).ask, write: () => {} }), undefined, "skipped: the first launch sets it up")
  assert.equal((await chooseCouncil({ registry: staffed, picks })).length, 3, "without a terminal, all of it")
  assert.equal((await chooseCouncil({ registry: staffed, picks, values: { council: "1" } })).length, 1)
  await assert.rejects(chooseCouncil({ registry: staffed, picks, values: { council: "4" } }), /--council takes 0 to 3 members; 4 is not that/)
  const seated = withProposedCouncil(staffed, picks)
  const notes = terminal([])
  assert.equal(await chooseCouncil({ registry: seated, picks, values: { council: "1" }, ask: notes.ask, write: notes.write }), undefined)
  assert.match(notes.seen.written, /The council is set up already, so --council changed nothing; \/council changes its members\./)
  assert.deepEqual(notes.seen.questions, [], "a council set up already is not asked about")
  // The summary says what Mission control will show: main, the coders, the code reviewers and the council apart.
  assert.equal(teamSummary(seated), ["Your team, as Mission control shows it:", "  Main            @main · qwen36", "  Coders          4 on @coder · qwen36 (coder-1, coder-2, coder-3, coder-4)",
    "  Code reviewers  1 on @reviewer · ornith (code-review)", "  Council         skeptic on pr-262k, pragmatist on pr-524k, inventor on qwen36-a",
    "                  advisors on decisions (/council); they review no code", ""].join("\n"))
  assert.match(teamSummary(withProposedCouncil(staffed, [])), /\n  Council         none; \/council adds members\n$/)
  assert.match(teamSummary(staffed), /\n  Council         the first launch sets it up on the models your servers serve; \/council changes it\n$/)
  assert.deepEqual(councilMembers(seated).map((member) => member.model), ["nurel/pr-262k", "nurel/pr-524k", "nurel/qwen36-a"])
})

// ./setup.sh in a terminal, as a new user runs it against a gateway: the team questions (an
// answer it cannot read asked again, never taken as no), the council shown and kept, then the
// summary, and a registry that holds exactly that team.
test("setup's team step at a terminal: coders and code reviewers as counted, the council apart, and a summary that matches the registry", { skip: !existsSync("/usr/bin/python3") && "python3 is needed to drive a terminal", timeout: 180000 }, async (t) => {
  const directory = await folder(t)
  const gateway = await fakeGateway(t, { doc: () => changed({ pennyroyal: { state: "offline" } }) })
  const runtime = path.join(directory, "runtime")
  await writeFile(runtime, `#!/bin/sh\necho ${RUNTIME.version}\n`, { mode: 0o755 })
  await mkdir(path.join(directory, "home"))
  const filename = path.join(directory, "workflow.json")
  const answers = [["Add a short command for NurelCode?", "no"], ["Look for model servers on your network?", "no"], ["Main model server URL (Enter to skip): ", gateway.url], ["Your key for ", KEY],
    ["How many coders? [4, 0 for none] ", "two"], ["How many coders? [4, 0 for none] ", "3"], ["How many code reviewers? [1, 0 for none] ", "2"],
    ["Add another server for agents? (URL or Enter to skip): ", ""], ["How many council members? ", ""]]
  const driver = `
import json, os, pty, select, signal, sys, time
answers = json.loads(sys.argv[1])
pid, fd = pty.fork()
if pid == 0:
    os.execvpe(sys.argv[2], sys.argv[2:], os.environ)
out, index, status, seen = b"", 0, None, 0
deadline = time.time() + 150
while time.time() < deadline:
    ready, _, _ = select.select([fd], [], [], 0.2)
    if ready:
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            chunk = b""
        if not chunk:
            break
        out += chunk
    # Each answer goes once its question shows after the previous answer and waits at its prompt.
    if index < len(answers) and answers[index][0].encode() in out[seen:] and (out.endswith(b": ") or out.endswith(b"] ")):
        time.sleep(0.1)
        os.write(fd, answers[index][1].encode() + b"\\r")
        seen = len(out)
        index += 1
end = time.time() + 5
while status is None and time.time() < end:
    done, code = os.waitpid(pid, os.WNOHANG)
    status = code if done else None
    time.sleep(0.05 if status is None else 0)
if status is None:
    os.kill(pid, signal.SIGKILL)
    status = os.waitpid(pid, 0)[1]
sys.stdout.write(out.decode(errors="replace").replace("\\r\\n", "\\n"))
sys.stdout.write("\\nANSWERED %d\\nCHILD-EXIT %d\\n" % (index, os.waitstatus_to_exitcode(status)))
`
  const child = spawn("/usr/bin/python3", ["-I", "-c", driver, JSON.stringify(answers), process.execPath, fileURLToPath(new URL("../src/setup.js", import.meta.url)),
    "--registry", filename, "--runtime", runtime, "--no-install", "--no-shell", "--bin-dir", path.join(directory, "bin")], { cwd: directory,
    env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), NURELCODE_KEY_STORE: "file", TERM: "dumb", SHELL: "/bin/sh" } })
  const output = []
  child.stdout.on("data", (chunk) => output.push(chunk))
  child.stderr.on("data", (chunk) => output.push(chunk))
  await once(child, "close")
  const transcript = Buffer.concat(output).toString()
  assert.match(transcript, new RegExp(`\\nANSWERED ${answers.length}\\nCHILD-EXIT 0\\n$`), transcript)
  assert.match(transcript, /How many coders\? \[4, 0 for none\] two\r?\nType a number from 0 to 16\.\r?\nHow many coders\? \[4, 0 for none\] 3/, "an answer it cannot read is asked again")
  assert.match(transcript, /The council deliberates on decisions when you or main ask with \/council; it reviews no code\./)
  assert.match(transcript, new RegExp([/Your team, as Mission control shows it:\n/, /  Main            @main · qwen36\n/, /  Coders          3 on @coder · qwen36 \(coder-1, coder-2, coder-3\)\n/,
    /  Code reviewers  2 on @reviewer · ornith \(code-review, reviewer\)\n/, /  Council         skeptic on pr-262k, pragmatist on pr-524k, inventor on qwen36-a\n/].map((part) => part.source).join("")), transcript)
  assert.doesNotMatch(transcript, new RegExp(KEY), "the key is never shown")
  const registry = await loadRegistry(filename)
  assert.deepEqual([enabled(registry, "coder"), enabled(registry, "reviewer")], [["coder-1", "coder-2", "coder-3"], ["code-review", "reviewer"]])
  assert.deepEqual(councilMembers(registry).map((member) => [member.name, member.model]), [["skeptic", "nurel/pr-262k"], ["pragmatist", "nurel/pr-524k"], ["inventor", "nurel/qwen36-a"]])
})

test("main pinned to a gateway model that cannot serve now is a problem setup and connect offer @main for; a role or a running model is not", async () => {
  const doc = changed({ pennyroyal: { state: "offline" } })
  const registry = await onGateway(doc)
  assert.equal(pinnedMainProblem(registry, doc), undefined, "main on @main follows what runs")
  const pinned = selectModel(registry, `${registry.main.split("/")[0]}/pennyroyal`)
  assert.match(pinnedMainProblem(pinned, doc), /pennyroyal is offline on the gateway/)
  assert.equal(pinnedMainProblem(selectModel(registry, `${registry.main.split("/")[0]}/qwen36`), doc), undefined, "a pinned model that runs stays")
  assert.equal(pinnedMainProblem(pinned, undefined), undefined, "without the gateway's document nothing is claimed")
})

test("Connect keeps creative work separate from general coder counts and routes by capability", async () => {
  const { coderPlacements } = await import("../src/coder-routing.js")
  const { freezeTask, teamRoster } = await import("../src/team-config.js")
  const { writerSystem } = await import("../src/team-writer.js")
  const { visionBacking } = await import("../src/vision.js")
  const { roleRows, chainChoices, roleChoiceProblem } = await import("../src/connect-roles.js")
  const doc = changed()
  doc.models.push(...["canvas", "reader"].map((alias) => ({ alias, state: "ready", context: { window: 65536 },
    caps: { tools: alias === "canvas", vision: alias === "reader" } })))
  Object.assign(doc.roles, { creative: ["canvas"], vision: ["reader"] })
  const ui = terminal(["1", "1", ""])
  const counts = await chooseTeam({ registry: await newRegistry(), roles: roles(doc), ask: ui.ask, write: ui.write })
  assert.deepEqual(counts, { coders: 1, reviewers: 1, creatives: 1 })
  const registry = (await withTeam(await onGateway(doc), "nurel", counts)).registry
  assert.equal(registry.specialists.creative.model, "nurel/creative")
  assert.equal(visionBacking(registry).model, "nurel/vision")
  assert.match(teamSummary(registry), /Creative coders.*@creative/)
  const pick = async (task) => (await coderPlacements(registry, { agents: ["creative", "coder-1"] }, task))[0]
  for (const title of ["Animate a button", "Frontend", "Visual design", "UX", "Motion graphics"]) {
    assert.equal((await pick({ title })).agent, "creative")
  }
  assert.equal((await pick({ title: "Update the database" })).agent, "coder-1")
  await assert.rejects(pick({ specialties: ["animation"], assignment: "require", needs_vision: true }), /vision/)
  assert.ok(teamRoster(registry).find((row) => row.name === "creative").strengths.includes("animation"))
  assert.match(writerSystem({ agent: "creative", snapshot: freezeTask(registry, "creative") }), /preview.*frames.*workflow_image_check.*workflow_message/)
  const council = withProposedCouncil(registry, await proposeCouncil(registry, {}, async () => { throw new Error("no external servers") }))
  assert.equal(council.council.members.inventor.model, "nurel/creative")
  const reduced = (await withTeam(registry, "nurel", { coders: 0 })).registry
  assert.deepEqual(enabled(reduced, "coder"), ["creative"])
  const off = (await withTeam(reduced, "nurel", { creatives: 0 })).registry
  assert.deepEqual(enabled((await withTeam(off, "nurel", { creatives: 1 })).registry, "coder"), ["creative"])
  const rows = roleRows({ roles: {} }, doc)
  for (const [role, bad] of [["creative", "reader"], ["vision", "canvas"]]) {
    const row = rows.find((item) => item.role === role)
    assert.ok(roleChoiceProblem(doc, row, [...doc.roles[role], bad]))
    assert.ok(chainChoices(doc, row).find((item) => item.alias === bad).refused)
    assert.equal(roleChoiceProblem(doc, row, doc.roles[role]), undefined)
  }
  doc.roles.creative.push("reader")
  assert.equal(roles(doc).creative.tools, false)
  await assert.rejects(withTeam(await onGateway(doc), "nurel", { creatives: 1 }), /tool calling/)
})

test("creative strengths follow the serving alias, with local marks winning through refresh", async () => {
  const { setStrengths } = await import("../src/agents.js")
  const { applyModelChanges } = await import("../src/model-sync.js")
  const { gatewayUpdates } = await import("../src/nurel-connect.js")
  const { teamRoster } = await import("../src/team-config.js")
  const doc = changed()
  const engines = doc.models.filter((item) => item.state === "ready" && item.caps.tools).slice(0, 2)
  doc.roles.creative = engines.map((item) => item.alias)
  engines[0].caps.strengths = ["animation", "bad tag", "animation"]
  engines[1].strengths = ["frontend"]
  const tags = (registry) => teamRoster(registry).find((entry) => entry.name === "creative").strengths
  const registry = (await withTeam(await onGateway(doc), "nurel", { creatives: 1 })).registry
  assert.deepEqual(tags(registry), ["animation"])
  const alias = Object.keys(registry.providers.nurel.models).find((key) => registry.providers.nurel.models[key].id === engines[0].alias)
  const marked = setStrengths(registry, "nurel/" + alias, ["ui"])
  assert.deepEqual(tags(marked), ["ui"])
  engines[0].state = "offline"
  const refresh = (current) => applyModelChanges(current, gatewayUpdates(current, "nurel", doc))
  assert.deepEqual(tags(refresh(marked)), ["frontend"])
  assert.deepEqual(tags(refresh(setStrengths(marked, "nurel/creative", ["illustration"]))), ["illustration"])
})
