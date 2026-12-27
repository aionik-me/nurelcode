import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { fakeRegistry, marker, permissionSession } from "./fixtures/permission-session.js"

// What the permission table (src/permissions-command.js) says, measured on the pinned runtime with
// NurelCode's real launch configuration and a scripted model: each call is asked, allowed or refused
// as the table says, each answer does what it says, and "always" lasts as long as it is documented to.

const executable = process.env.NURELCODE_TEST_OPENCODE
const bash = (command) => ({ tool: "bash", args: { command, description: "probe" } })
const task = (agent, child, call) => ({ tool: "task", child, args: { description: "probe", subagent_type: agent, prompt: marker({ id: child, ...call }) } })
const probe = (permission) => ({ tool: "workflow_ask_probe", args: { permission } })
const asked = (result) => result.asks.map((ask) => `${ask.permission}: ${ask.patterns.join(" | ")}`)
const REJECTED = /The user rejected permission/
const DENIED = /specified a rule which prevents/

const SPECIALISTS = { chat: { kind: "agent", role: "primary", enabled: true, model: "fake/fake-model", description: "A chat agent", steps: 8 },
  helper: { kind: "agent", enabled: true, model: "fake/fake-model", description: "A read-only helper", steps: 8 } }

async function setup(project) {
  await writeFile(path.join(project, ".env"), "SECRET=1\n")
  await writeFile(path.join(project, ".env.example"), "SECRET=\n")
  // A link inside the project to a folder outside it, as a cloned repository may hold.
  await symlink("/etc", path.join(project, "etclink"))
}

// Paths outside the project and the temporary folders (the fixture itself lives in one): never made,
// since the runtime asks before it looks.
const OUTSIDE = "/nurel-permissions-outside"

test("installed runtime: main's and a chat agent's asks, each answer, the scope of always, and what no rule names", { skip: !executable, timeout: 300000 }, async (t) => {
  const run = await permissionSession(t, { name: "permissions-asks", timeout: 290000, registry: fakeRegistry(SPECIALISTS), setup,
    configure: (config) => config.plugin.unshift([new URL("./fixtures/ask-probe-plugin.js", import.meta.url).href, {}]),
    steps: [
      // Patterns: sudo asks however a shell line places it as a command of its own...
      ...["sudo -n true", "sudo", "  sudo -n true", "true && sudo -n true", "true; sudo -n true", "echo x | sudo -n true", "(sudo -n true)", "echo $(sudo -n true)", "echo `sudo -n true`",
        "true\nsudo -n true", "sudo -n true 2>/dev/null", "npm i -g left-pad --dry-run", "git init -q scratch"].map((command) => ({ ...bash(command), label: `asks: ${command}` })),
      // ...and not where another command runs it: the runtime matches each command's own words.
      ...["command sudo -n true", "/usr/bin/sudo -n true", "FOO=1 sudo -n true", "env sudo -n true", "sh -c 'sudo -n true'", "echo true | xargs sudo -n", "nice sudo -n true"]
        .map((command) => ({ ...bash(command), label: `unasked: ${command}` })),
      // Answers: once allows that call only; reject refuses it and the model is told; always allows its pattern.
      { ...bash("git init -q once1"), label: "once", answer: () => "once" },
      { ...bash("git init -q once2"), label: "once is not remembered" },
      { ...bash("sudo -n true"), label: "always", answer: () => "always" },
      { ...bash("sudo -n -v"), label: "always covers the pattern, in this session" },
      { ...bash("sudo -n -k"), label: "always covers another session", session: "other" },
      { ...bash("sudo -n true"), label: "always covers a chat agent", session: "chat", agent: "chat" },
      { tool: "read", args: { filePath: `${OUTSIDE}/a.txt` }, label: "always outside", answer: () => "always" },
      { tool: "write", args: { filePath: `${OUTSIDE}/b.txt`, content: "x" }, label: "a read's always covers writes there" },
      // Plugin-raised asks are never remembered: always allows that one call.
      { ...probe("browser_install"), label: "plugin ask always", answer: () => "always" },
      { ...probe("browser_install"), label: "plugin ask again" },
      // Environment files, links and .. paths.
      { tool: "read", args: { filePath: ".env" }, label: ".env asks" },
      { tool: "read", args: { filePath: ".env.example" }, label: ".env.example is allowed" },
      { ...bash("cat .env"), label: "bash reads .env unasked" },
      { tool: "read", args: { filePath: "../../../../../../../etc/hosts" }, label: ".. outside asks" },
      { tool: "read", args: { filePath: "etclink/hosts" }, label: "a link out is refused, naming the real path" },
      { tool: "write", args: { filePath: "etclink/nurel-probe.txt", content: "x" }, label: "a write through a link out is refused" },
      // Subagents: a read-only agent never reads outside, whatever was answered always; a chat agent
      // starts no subagent main could not (the council's agent runs commands unasked).
      { ...task("helper", "child_read", { tool: "read", args: { filePath: `${OUTSIDE}/c.txt` } }), label: "read-only agent outside after always" },
      { ...task("council", "child_council", bash("sudo -n true")), label: "chat agent tasks the council", session: "chat", agent: "chat" },
      // Always lasts until the runtime restarts.
      { ...bash("sudo -n true"), label: "always ends with the runtime", restart: true },
    ] })
  const by = Object.fromEntries(run.results.map((result) => [result.step, result]))
  for (const result of run.results.filter((item) => item.step.startsWith("asks: "))) {
    assert.ok(result.asks.length && result.asks.every((ask) => ask.permission === "bash"), `${result.step}: ${JSON.stringify(asked(result))}`)
    assert.match(result.output, REJECTED, result.step)
  }
  assert.deepEqual(asked(by["asks: true && sudo -n true"]), ["bash: true | sudo -n true"], "each command of a line is matched on its own")
  assert.deepEqual(asked(by["asks: echo `sudo -n true`"]), ["bash: echo `sudo -n true` | sudo -n true"], "a substitution's command too")
  for (const result of run.results.filter((item) => item.step.startsWith("unasked: "))) {
    assert.deepEqual(result.asks, [], result.step)
    assert.equal(result.status, "completed", result.step)
  }
  assert.equal(by.once.status, "completed")
  assert.deepEqual(by.once.asks.map((ask) => ask.always), [["git init *"]])
  assert.match(by["once is not remembered"].output, REJECTED)
  assert.deepEqual(by.always.asks.map((ask) => [ask.patterns, ask.always]), [[["sudo -n true"], ["sudo *"]]])
  for (const step of ["always covers the pattern, in this session", "always covers another session", "always covers a chat agent"]) {
    assert.deepEqual(by[step].asks, [], step)
    assert.equal(by[step].status, "completed", step)
  }
  assert.deepEqual(asked(by["always outside"]), [`external_directory: ${OUTSIDE}/*`])
  assert.deepEqual(by["a read's always covers writes there"].asks, [])
  assert.doesNotMatch(by["a read's always covers writes there"].output, REJECTED, "the write got past the permission check (it failed only for want of the folder)")
  assert.deepEqual(asked(by["plugin ask always"]), ["browser_install: probe browser_install"])
  assert.equal(by["plugin ask always"].status, "completed")
  assert.match(by["plugin ask again"].output, REJECTED)
  assert.deepEqual(asked(by[".env asks"]), ["read: .env"])
  assert.equal(by[".env.example is allowed"].status, "completed")
  assert.equal(by["bash reads .env unasked"].status, "completed")
  assert.match(by["bash reads .env unasked"].output, /SECRET=1/)
  assert.deepEqual(asked(by[".. outside asks"]), ["external_directory: /etc/*"])
  for (const step of ["a link out is refused, naming the real path", "a write through a link out is refused"]) {
    assert.deepEqual(by[step].asks, [], step)
    assert.match(by[step].output, /leads outside the project through a link, to \/(private\/)?etc\//, step)
  }
  assert.match(by["read-only agent outside after always"].child.output, /a read-only agent reads inside the project/)
  assert.match(by["chat agent tasks the council"].output, DENIED)
  assert.deepEqual(asked(by["always ends with the runtime"]), ["bash: sudo -n true"])
})

test("installed runtime: with prompts skipped main and chat agents ask nothing but the always-asks, and every deny stays", { skip: !executable, timeout: 240000 }, async (t) => {
  const run = await permissionSession(t, { name: "permissions-skip", timeout: 230000, registry: fakeRegistry(SPECIALISTS), setup, launch: { skip: true },
    configure: (config) => config.plugin.unshift([new URL("./fixtures/ask-probe-plugin.js", import.meta.url).href, {}]),
    steps: [
      { ...bash("sudo -n true"), label: "main sudo" },
      { ...bash("git init -q scratch"), label: "main git init" },
      { tool: "read", args: { filePath: `${OUTSIDE}/a.txt` }, label: "main outside" },
      { tool: "read", args: { filePath: ".env" }, label: "main .env" },
      { ...probe("browser_install"), label: "main browser install" },
      { ...bash("sudo -n true"), label: "chat sudo", session: "chat", agent: "chat" },
      { tool: "read", args: { filePath: `${OUTSIDE}/b.txt` }, label: "chat outside", session: "chat", agent: "chat" },
      { tool: "read", args: { filePath: ".env" }, label: "chat .env", session: "chat", agent: "chat" },
      { ...probe("testing_commands"), label: "main testing commands" },
      { ...probe("testing_commands"), label: "chat testing commands", session: "chat", agent: "chat" },
      { ...task("helper", "child_outside", { tool: "read", args: { filePath: `${OUTSIDE}/c.txt` } }), label: "read-only agent outside" },
      { ...task("council", "child_council", bash("sudo -n true")), label: "chat agent tasks the council", session: "chat", agent: "chat" },
    ] })
  const by = Object.fromEntries(run.results.map((result) => [result.step, result]))
  for (const step of ["main sudo", "main git init", "main outside", "main .env", "main browser install", "chat sudo", "chat outside", "chat .env"]) {
    assert.deepEqual(by[step].asks, [], step)
    assert.doesNotMatch(by[step].output, /rejected permission|specified a rule/, step)
  }
  for (const step of ["main testing commands", "chat testing commands"]) {
    assert.deepEqual(asked(by[step]), ["testing_commands: probe testing_commands"], `${step} still asks`)
    assert.match(by[step].output, REJECTED)
  }
  assert.match(by["read-only agent outside"].child.output, /a read-only agent reads inside the project/, "a read-only agent's limit stays")
  assert.match(by["chat agent tasks the council"].output, DENIED)
})

test("installed runtime: visiting siblings prompts no parent grant, but leaving the workspace still asks", { skip: !executable }, async (t) => {
  const steps = []
  const run = await permissionSession(t, { name: "shell-folders", registry: fakeRegistry(), steps,
    // The fixture runs under the otherwise pre-approved OS temporary folder.
    configure: (config) => { config.agent.nurel.permission.external_directory = { "*": "ask" } },
    setup: async (project) => {
      for (const folder of ["demo/a", "demo/b"]) await mkdir(path.join(project, folder), { recursive: true })
      steps.push(bash("PY=python; cd demo/a && touch unexpected && cd .. && cd b && pwd"),
        bash("cd demo/a\npwd\ncd ..\ncd b\npwd"),
        bash("cd 'demo/a' && cd ../b && pwd"),
        { tool: "bash", args: { command: "test ! -e unexpected && pwd", workdir: path.join(project, "demo/a"), description: "probe" } },
        bash("(cd demo/a && pwd) && (cd demo/b && pwd)"),
        bash("cd .. && pwd"), bash("cd demo && cd .. && cd .. && pwd"),
        bash(`cd ${project} && cd demo/a && for f in intro-*.mp4 ending-*.png; do echo "$f"; done; ls -la; cd ../.. && git status --short | head -12`))
    } })
  const [chain, lines, sibling, explicit, groups, outside, beyond, loop] = run.results
  assert.deepEqual(asked(loop), [])
  assert.match(loop.output, /Nothing ran.*workdir/)
  for (const attempt of [chain, lines, sibling]) {
    assert.deepEqual(asked(attempt), [])
    assert.equal(attempt.status, "error")
    assert.match(attempt.output, /Nothing ran.*workdir.*demo\/a.*demo\/b/)
  }
  assert.deepEqual(asked(explicit), [])
  assert.equal(explicit.output.trim(), path.join(run.project, "demo/a"))
  assert.deepEqual(asked(groups), [])
  assert.deepEqual(groups.output.trim().split("\n"), ["demo/a", "demo/b"].map((dir) => path.join(run.project, dir)))
  for (const attempt of [outside, beyond]) {
    assert.deepEqual(asked(attempt), [`external_directory: ${run.directory}/*`])
    assert.match(attempt.output, REJECTED)
  }
})

test("installed runtime: a mistyped macOS worktree root fails before a permission prompt", { skip: !executable }, async (t) => {
  const workdir = "/var/folders/xx/nonexistent-nurelcode-test-root/T/nurelcode/integration/src/ui"
  const filePath = workdir + "/ui.css"
  const run = await permissionSession(t, { name: "missing-scratch", registry: fakeRegistry(), steps: [
    { tool: "edit", args: { filePath, oldString: "blue", newString: "green" } },
    { tool: "read", args: { filePath: "/private" + filePath } },
    { tool: "bash", args: { command: "pwd", workdir, description: "probe" } },
  ] })
  assert.equal(run.results.length, 3)
  for (const attempt of run.results) {
    assert.deepEqual(asked(attempt), [])
    assert.equal(attempt.status, "error")
    assert.match(attempt.output, /git worktree list --porcelain/)
  }
})

test("installed runtime: Main skips managed plugin discovery before asking and still asks on writes", { skip: !executable }, async (t) => {
  const steps = []
  const run = await permissionSession(t, { name: "plugin-discovery", registry: fakeRegistry(), ready: ["godot", "blender", "browser", "ffmpeg"], steps,
    setup: async (project, directory) => {
      const install = path.join(directory, "data/nurelcode/godot")
      await mkdir(install, { recursive: true })
      await mkdir(path.join(project, "godot"))
      steps.push(bash("ls -la ~/.local/share/nurelcode 2>/dev/null | head -40; ls -la ~/.local/share/nurelcode/godot 2>/dev/null | head -40"),
        bash("which godot"), bash("find ~ -name blender"), bash("ls -la ~/.local/share/nurelcode/browsers"),
        bash("ls " + install), bash("ls -la ~/.local/share/nurelcode/ffmpeg"), bash("ls -la godot"),
        bash("touch " + install + "/protected"), bash("ls " + install + "; touch " + install + "/protected"))
    } })
  const tools = ["workflow_godot", "workflow_godot", "workflow_blender", "workflow_app_view", "workflow_godot", "workflow_video_check"]
  for (const [index, tool] of tools.entries()) {
    const result = run.results[index]
    assert.deepEqual(asked(result), [])
    assert.match(result.output, new RegExp(tool))
  }
  assert.equal(run.results[6].status, "completed")
  for (const write of run.results.slice(7)) {
    assert.ok(asked(write).some((ask) => ask.startsWith("bash: ")), JSON.stringify(write))
    assert.match(write.output, REJECTED)
  }
})
