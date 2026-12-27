import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"
import { COMMANDS, OPTIONS, checkCommand, commandUsage, everyPath, shownOptions } from "../src/cli-commands.js"
import { commandHelp } from "../src/help.js"
import { PLUGINS } from "../src/plugins/catalog.js"
import { findProject } from "../src/project-root.js"
import { removeLast } from "./fixtures/remove-last.js"

const entry = fileURLToPath(new URL("../src/entry.js", import.meta.url))

async function folder(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-cli-commands-")))
  removeLast(t, directory)
  return directory
}

// The CLI in `cwd` with a home, folders and registry of the test's own, and keys in a file, never the Keychain.
async function cli(t, cwd, ...args) {
  const home = await folder(t)
  const env = { PATH: process.env.PATH, HOME: home, XDG_STATE_HOME: path.join(home, "state"), XDG_CONFIG_HOME: path.join(home, "config"), XDG_DATA_HOME: path.join(home, "data"),
    XDG_CACHE_HOME: path.join(home, "cache"), NURELCODE_REGISTRY: path.join(home, "workflow.json"), NURELCODE_KEY_STORE: "file" }
  return promisify(execFile)(process.execPath, [entry, ...args], { cwd, env, timeout: 30000 })
    .then((result) => ({ code: 0, ...result }), (error) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }))
}

// Every folder under `directory`, by its path inside it.
const folders = async (directory) => (await readdir(directory, { recursive: true, withFileTypes: true })).filter((item) => item.isDirectory())
  .map((item) => path.relative(directory, path.join(item.parentPath, item.name))).sort()

test("an unknown command or subcommand is named first, with the nearest real one, before any setting is read", async (t) => {
  assert.throws(() => checkCommand(["tem"], []), /^Error: Unknown command: tem\. Did you mean team\?/)
  assert.throws(() => checkCommand(["team", "cancel"], []), /^Error: Unknown command: team cancel\. Use team show, team set, .* or team log; nurelcode team -h shows them\.$/)
  assert.throws(() => checkCommand(["team", "prnue"], []), /Did you mean prune\?/)
  assert.throws(() => checkCommand(["council"], []), /nurelcode help council/)
  assert.throws(() => checkCommand(["tmux"], []), /nurelcode help tmux/)
  // Without a registry or a main model: the command's own error, not "No model server is set up yet".
  const directory = await folder(t)
  for (const [args, message] of [[["collab"], /^Use --exchange DIR/], [["council"], /^council: the council is not a command/], [["team", "bogus"], /^Unknown command: team bogus\./],
    [["tmux"], /^tmux: tmux is not a NurelCode command/], [["modle", "select", "x/y"], /^Unknown command: modle\. Did you mean model\?/]]) {
    const result = await cli(t, directory, ...args)
    assert.equal(result.code, 1, args.join(" "))
    assert.match(result.stderr, message, args.join(" "))
  }
})

test("every command takes only its own options and arguments, and says which those are", () => {
  for (const [positionals, options, message] of [
    [["machine", "show"], ["description"], /^--description applies to agent add, agent update, not machine show: machine show takes no options of its own\.$/],
    [["team", "stats"], ["url"], /^--url applies to .*, not team stats: team stats takes --days, --json\.$/],
    [["testing", "show"], ["path"], /, not testing show: testing show takes no options of its own\./],
    [["list"], ["provider"], /, not list: list takes no options of its own\./],
    [["goal", "show"], ["reason"], /, not goal show:/], [["team", "pause"], ["yes"], /, not team pause: team pause takes --reason\./],
    [["team", "prune"], ["yes"], /, not team prune:/], [["transfer", "list"], ["delete"], /^--delete applies to transfer, not transfer list/],
    [["team", "reconcile"], ["reason"], /, not team reconcile:/], [["lock", "release", "x"], ["delete"], /, not lock release: lock release takes --host, --yes\./],
    [["team", "log", "prune"], ["task"], /, not team log prune: team log prune takes --keep-days, --before\./],
    [["init"], ["main-model"], /^Unknown option --main-model: init takes no options of its own\. init sets up no model server/],
    [["team", "show", "X"], [], /^team show takes no arguments, not "X"\. Use nurelcode team show$/],
    [["team", "set", "X"], [], /^team set takes no arguments, not "X"\./], [["goal", "show", "X"], [], /^goal show takes no arguments/],
    [["team", "log", "prune", "X"], [], /^team log prune takes no arguments/], [["key", "remove", "NAME", "extra"], [], /^key remove takes at most 1 argument, not "extra"\. Use nurelcode key remove NAME/],
    [["version", "X"], [], /^version takes no arguments/], [["agent", "remove"], [], /^agent remove needs NAME\. Use nurelcode agent remove NAME/],
    [["list"], [], undefined], [["doctor"], ["probe"], undefined], [["model", "strengths", "a/b", "fast", "careful"], [], undefined], [["team"], ["json"], /not team show/],
  ]) {
    if (!message) {
      assert.doesNotThrow(() => checkCommand(positionals, options), positionals.join(" "))
      continue
    }
    assert.throws(() => checkCommand(positionals, options), (error) => message.test(error.message), positionals.join(" "))
  }
  assert.throws(() => checkCommand(["list"], [], { passthrough: true }), /^Error: list takes nothing after --/)
  assert.equal(checkCommand(["run"], ["agent"], { passthrough: true }).path.join(" "), "run")
  assert.deepEqual(checkCommand(["team"], []).path, ["team", "show"], "a default subcommand")
  assert.equal(commandUsage(["team", "prune"]), "nurelcode team prune [--task ID] [--dry-run] [--delete-branches] [--json]")
})

test("Connect validates each operation before touching the registry or contacting a gateway", async (t) => {
  const directory = await folder(t)
  for (const [args, message] of [
    [["loras", "--main"], /not connect loras: connect loras takes --provider/],
    [["loras", "other"], /connect loras takes no arguments/],
    [["roles", "set", "coder"], /connect roles set needs ALIAS/],
    [["roles", "set", "coder", "primary", "--reviewer"], /not connect roles set/],
    [["http://127.0.0.1:9", "--provider", "team"], /--provider selects an existing gateway/],
  ]) {
    const result = await cli(t, directory, "connect", ...args)
    assert.equal(result.code, 1, args.join(" "))
    assert.match(result.stderr, message)
    assert.equal(result.stdout, "")
  }
})

test("help follows nested commands and includes every plugin without requiring setup", async (t) => {
  const directory = await folder(t)
  const update = await cli(t, directory, "agent", "update", "--default", "-h")
  assert.equal(update.code, 0, update.stderr)
  assert.equal(update.stdout, commandHelp(["help", "agent", "update"]))
  assert.match(commandHelp(["help", "connect", "loras"]), /^nurelcode connect loras\n[\s\S]*--provider NAME[\s\S]*help video/)
  assert.match(commandHelp(["connect", "roles", "set"]), /^nurelcode connect roles set\n[\s\S]*ROLE default/)
  assert.throws(() => commandHelp(["help", "goal", "sho"]), /Unknown help topic: goal sho. Did you mean show/)
  assert.throws(() => commandHelp(["team", "log", "prnue"]), /Did you mean prune/)
  for (const topic of ["gallery", "screens", "screenshots", "visual"]) {
    assert.match(commandHelp(["help", topic]), /Open \/screens/)
    assert.equal(commandHelp([topic]), commandHelp(["help", topic]))
  }
  assert.match(commandHelp(["help", "research"]), /\/research/)
  assert.match(commandHelp(["help", "relentless"]), /\/relentless/)
  for (const name of ["sessions", "ssh", "remote", "companion", "send", "collab", "host"]) {
    const help = await cli(t, directory, name, "-h")
    assert.equal(help.code, 0, help.stderr)
    const guide = await cli(t, directory, "help", name)
    assert.equal(guide.code, 0, guide.stderr)
    assert.equal(help.stdout, guide.stdout)
    if (name !== "host") assert.doesNotMatch(help.stdout, /Common options:/, name)
  }
  for (const plugin of PLUGINS) {
    const guide = commandHelp(["help", "plugin", plugin.id])
    assert.ok(guide.startsWith(`nurelcode help plugin ${plugin.id}\n`), plugin.id)
    assert.equal(commandHelp(["plugin", "status", plugin.id]), guide)
    assert.ok(guide.includes(`nurelcode plugin status ${plugin.id}`), plugin.id)
  }
})

test("hand-added lessons cannot silently accept different wording", async (t) => {
  const directory = await folder(t)
  const file = path.join(directory, ".nurel", "lessons.md")
  await mkdir(path.dirname(file))
  const original = "- [L1] (coder) Run the focused tests.\n"
  await writeFile(file, original)
  const result = await cli(t, directory, "lessons", "accept", "L1", "--text", "Run every test.")
  assert.equal(result.code, 1)
  assert.match(result.stderr, /--text rewords a proposal/)
  assert.equal(await readFile(file, "utf8"), original)
  assert.match((await cli(t, directory, "lessons")).stdout, /hand-added, not accepted/)
  assert.match(commandHelp(["lessons", "remove"]), /nurelcode lessons remove LESSON/)
})

test("every option a command takes is in its help, and every option its help's usage lines show is one it takes", () => {
  const paths = everyPath().filter((entry) => !entry.node.own)
  const problems = paths.flatMap((entry) => {
    const text = commandHelp(entry.path)
    const missing = shownOptions(entry.node).filter((name) => !new RegExp(`(?<![\\w-])--${name}(?![\\w-])`).test(text))
      .map((name) => `${entry.path.join(" ")}: --${name} is not in its help`)
    // A usage line (nurelcode WORDS ...) belongs to the command its words name; what follows -- and
    // what a quoted command runs are not NurelCode's options.
    const stray = text.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("nurelcode ")).flatMap((line) => {
      const own = line.split(" -- ")[0].replace(/'[^']*'|"[^"]*"/g, "")
      const words = own.split(/\s+/).slice(1)
      const node = words.slice(1).reduce((found, word) => {
        if (found.done || !found.node.subcommands) return { ...found, done: true }
        const next = word.split("|").find((choice) => Object.hasOwn(found.node.subcommands, choice))
        if (next) return { node: found.node.subcommands[next], done: false }
        return found.node.default ? { node: Object.values(found.node.subcommands)[0], done: true } : { ...found, done: true }
      }, { node: COMMANDS[words[0]] ?? {}, done: !Object.hasOwn(COMMANDS, words[0] ?? "") })
      if (!Object.hasOwn(COMMANDS, words[0] ?? "") || COMMANDS[words[0]].own) return []
      const takes = new Set(["registry", "workspace", "help", ...node.node.options ?? []])
      return [...own.matchAll(/(?<![\w-])--([a-z][a-z-]*)/g)].map((match) => match[1]).filter((name) => !takes.has(name)).map((name) => `"${line}": --${name} is not an option of that command`)
    })
    return [...missing, ...stray]
  })
  assert.deepEqual([...new Set(problems)], [])
  // Every option belongs to some command; the root usage names every command but the runtime's own.
  const used = new Set(paths.flatMap((entry) => entry.node.options ?? []))
  assert.deepEqual(Object.keys(OPTIONS).filter((name) => !used.has(name) && !["registry", "workspace", "help"].includes(name)), [])
})

// Runs args in a terminal of its own (python3's pty), answering `answer` when it asks [y/N]: { code, output }.
const TERMINAL = `import os, pty, select, sys
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
out, sent = b"", False
while select.select([fd], [], [], 20)[0]:
    try:
        chunk = os.read(fd, 1024)
    except OSError:
        break
    if not chunk:
        break
    out += chunk
    if not sent and b"[y/N]" in out:
        os.write(fd, os.environ["ANSWER"].encode() + b"\\r")
        sent = True
status = os.waitpid(pid, 0)[1]
sys.stdout.write(out.decode(errors="replace"))
sys.exit(os.waitstatus_to_exitcode(status))
`

test("key remove asks at a terminal and removes only on yes; a script needs --yes", { skip: !existsSync("/usr/bin/python3") && "python3 is needed to drive a terminal" }, async (t) => {
  const config = await folder(t)
  const env = { PATH: process.env.PATH, HOME: config, XDG_CONFIG_HOME: config, NURELCODE_KEY_STORE: "file" }
  const keys = path.join(config, "nurelcode", "keys.json")
  const exec = (args, options) => promisify(execFile)(args[0], args.slice(1), { env, cwd: config, timeout: 30000, ...options })
    .then((result) => ({ code: 0, output: result.stdout + result.stderr }), (error) => ({ code: error.code, output: `${error.stdout}${error.stderr}` }))
  const saved = execFile(process.execPath, [entry, "key", "set", "OLD_KEY"], { env, cwd: config })
  saved.stdin.end("secret\n")
  await once(saved, "close")
  const declined = await exec(["python3", "-c", TERMINAL, process.execPath, entry, "key", "remove", "OLD_KEY"], { env: { ...env, ANSWER: "n" } })
  assert.equal(declined.code, 1, declined.output)
  assert.match(declined.output, /Remove OLD_KEY from .*keys\.json\? A provider that reads it needs it set again\. \[y\/N\] /)
  assert.match(declined.output, /Nothing removed: OLD_KEY stays in .*keys\.json\.\r?\n/)
  assert.match(await readFile(keys, "utf8"), /OLD_KEY/)
  const agreed = await exec(["python3", "-c", TERMINAL, process.execPath, entry, "key", "remove", "OLD_KEY"], { env: { ...env, ANSWER: "y" } })
  assert.equal(agreed.code, 0, agreed.output)
  assert.match(agreed.output, /Removed OLD_KEY from /)
  assert.doesNotMatch(await readFile(keys, "utf8"), /OLD_KEY/)
})

test("the root usage names every command, team log, scan and collab included, and each has a help topic", async (t) => {
  const directory = await folder(t)
  const usage = (await cli(t, directory, "help")).stdout
  assert.deepEqual(Object.keys(COMMANDS).filter((name) => !new RegExp(`(^|\\n) {2}(nurelcode )?${name}\\b`).test(usage)), [])
  assert.match(usage, /\n {2}team log \[--task ID\]/)
  // --opencode, the old name of --runtime, still works with a notice; help never names the runtime.
  assert.doesNotMatch(usage, /opencode/i)
  assert.match((await cli(t, directory, "version", "--opencode", "/nonexistent")).stderr, /^--opencode is now --runtime PATH; the old name still works for now\.\n/)
  for (const name of Object.keys(COMMANDS).filter((key) => key !== "help")) assert.doesNotThrow(() => commandHelp([name]), name)
  const collab = await cli(t, directory, "collab", "-h")
  assert.equal(collab.code, 0, collab.stderr)
  assert.match(collab.stdout, /^nurelcode collab\n\nUsage:\n {2}nurelcode collab post --exchange DIR/)
  assert.match((await cli(t, directory, "update", "-h")).stdout, /--apply +Run this release's own setup steps/)
  for (const name of ["research", "relentless"]) assert.match(commandHelp(["help", name]), /goal relentless on --research/)
})

test("the project is the nearest folder with .nurel, else the checkout's top, else the folder, and never the home or / above it", async (t) => {
  const root = await folder(t)
  const home = path.join(root, "home")
  const project = path.join(home, "code", "project")
  const deeper = path.join(project, "src", "deeper")
  await mkdir(deeper, { recursive: true })
  await mkdir(path.join(project, ".git"))
  assert.deepEqual(await findProject(deeper, { home }), { folder: project, why: "the top of its git checkout" })
  assert.deepEqual(await findProject(project, { home }), { folder: project })
  // A .nurel folder below the checkout's top is a project of its own; one above a nested checkout is not.
  await mkdir(path.join(project, "src", ".nurel"))
  assert.deepEqual(await findProject(deeper, { home }), { folder: path.join(project, "src"), why: "the nearest folder above with a .nurel folder" })
  const nested = path.join(project, "src", "vendor", "lib")
  await mkdir(path.join(nested, "inner"), { recursive: true })
  await writeFile(path.join(nested, ".git"), "gitdir: elsewhere\n")
  assert.deepEqual(await findProject(path.join(nested, "inner"), { home }), { folder: nested, why: "the top of its git checkout" })
  // A coder's task worktree under .nurel/worktrees/ is its own project: its agents run there.
  const worktree = path.join(project, ".nurel", "worktrees", "task-1")
  await mkdir(path.join(worktree, "src"), { recursive: true })
  await writeFile(path.join(worktree, ".git"), `gitdir: ${path.join(project, ".git", "worktrees", "task-1")}\n`)
  assert.deepEqual(await findProject(worktree, { home }), { folder: worktree })
  assert.deepEqual(await findProject(path.join(worktree, "src"), { home }), { folder: worktree, why: "the top of its git checkout" })
  // A home that is a checkout (dotfiles) or holds .nurel, and /, are never climbed into.
  const unrelated = path.join(home, "notes", "today")
  await mkdir(unrelated, { recursive: true })
  await mkdir(path.join(home, ".nurel"))
  await mkdir(path.join(home, ".git"))
  assert.deepEqual(await findProject(unrelated, { home }), { folder: unrelated })
  assert.deepEqual(await findProject(home, { home }), { folder: home })
})

test("a command in a subfolder works on the project, says so, and a read-only one creates nothing", async (t) => {
  const project = await folder(t)
  const deeper = path.join(project, "sub", "deeper")
  await mkdir(deeper, { recursive: true })
  await mkdir(path.join(project, ".git"))
  const before = await folders(project)
  for (const args of [["lessons"], ["goal", "show"], ["team", "prune", "--dry-run"], ["team", "stats"], ["team", "log"], ["cache"], ["timing"], ["memory"], ["transfer", "list"], ["bridge", "show"], ["production"]]) {
    const result = await cli(t, deeper, ...args)
    assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`)
    assert.match(result.stderr, new RegExp(`^Project: ${project.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(the top of its git checkout\\)\\.\\n`), args.join(" "))
    assert.deepEqual(await folders(project), before, `${args.join(" ")} created nothing`)
  }
  // --workspace always wins, and a host command run in the subfolder looks for the project's host.
  assert.match((await cli(t, deeper, "host", "status")).stdout, new RegExp(`No NurelCode host runs for ${project.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")};`))
  const explicit = await cli(t, project, "lessons", "--workspace", deeper)
  assert.doesNotMatch(explicit.stderr, /Project:/)
  assert.deepEqual(await folders(project), before)
})

test("a symlinked CLI actually runs the requested check and preserves failure status", async (t) => {
  const cwd = await folder(t)
  const link = path.join(cwd, "linked.js")
  await symlink(path.join(path.dirname(entry), "cli.js"), link)
  await assert.rejects(promisify(execFile)(process.execPath, [link, "godot", "replay"], { cwd, env: { PATH: process.env.PATH, HOME: cwd } }),
    (error) => error.code === 1 && /project.godot/.test(error.stderr))
})

test("missing, ambiguous and duplicate path options cannot select a fallback host or project", async (t) => {
  const cwd = await folder(t)
  for (const args of [
    ["host", "stop", "--yes", "--workspace"], ["host", "stop", "--registry", "--help"],
    ["host", "stop", "--workspace="], ["host", "stop", "--workspace", "   "],
    ["--workspace", "--", "project", "clear", "--apply"], ["--registry=", "sessions", "prune", "--apply"],
    ["--workspace", cwd, "project", "clear", "--workspace=other", "--apply"],
    ["--registry=one", "host", "stop", "--registry", "two"],
  ]) {
    const result = await cli(t, cwd, ...args)
    assert.equal(result.code, 1, args.join(" "))
    assert.match(result.stderr, /--(?:workspace|registry) (?:requires a path|only once)/)
    assert.equal(result.stdout, "")
  }
  const passed = await cli(t, cwd, "run", "--workspace", cwd, "--help", "--", "--workspace", "--registry=")
  assert.equal(passed.code, 0, passed.stderr)
  assert.match(passed.stdout, /^nurelcode run/)
})

test("sessions prune refuses project-scoped previews and deletion before reading the machine database", async (t) => {
  const cwd = await folder(t)
  for (const args of [["--workspace", cwd, "sessions", "prune", "--dead"], ["sessions", "prune", "--dead", "--apply", "--workspace=" + cwd]]) {
    const result = await cli(t, cwd, ...args)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /sessions prune covers every project.*cannot use --workspace/)
    assert.equal(result.stdout, "")
  }
  const help = await cli(t, cwd, "sessions", "prune", "--workspace", cwd, "--help")
  assert.equal(help.code, 0, help.stderr)
  assert.match(help.stdout, /refuses --workspace/)
  assert.doesNotMatch(help.stdout, /--workspace DIR/)
})

test("project clear requires the exact folder and accepts explicit paths on either side of the command", async (t) => {
  const project = await folder(t)
  const cwd = path.join(project, "subfolder")
  const registry = path.join(await folder(t), "alternate registry.json")
  const marker = path.join(project, ".nurel", "memory")
  await mkdir(cwd)
  await mkdir(path.dirname(marker))
  await writeFile(marker, "keep")
  const missing = await cli(t, cwd, "project", "clear")
  assert.equal(missing.code, 1)
  assert.match(missing.stderr, /exact NurelCode project root/)
  for (const args of [["--workspace", project, "project", "clear"], ["project", "clear", "--workspace=..", "--registry", registry]]) {
    const preview = await cli(t, cwd, ...args)
    assert.equal(preview.code, 0, preview.stderr)
    assert.ok(preview.stdout.startsWith("Project " + project + "\n"))
    assert.match(preview.stdout, /Preview only/)
  }
  for (const args of [["help", "project", "clear"], ["project", "-h"], ["project", "clear", "--apply", "--everything", "--help"]]) {
    const help = await cli(t, cwd, ...args)
    assert.equal(help.code, 0, help.stderr)
    assert.match(help.stdout, /nurelcode project clear .*--everything.*--local-only.*--apply/)
    assert.match(help.stdout, /typed confirmation/)
  }
  assert.equal(await readFile(marker, "utf8"), "keep")
})
