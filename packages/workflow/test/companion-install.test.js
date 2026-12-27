import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { companionLink } from "../src/companion.js"
import { agentPath, agentProblem } from "../src/companion-install.js"
import { removeLast } from "./fixtures/remove-last.js"

// nurelcode companion install, uninstall and status, each run as the user runs it, in a private home
// with a stand-in launchctl: nothing here reads or writes the real ~/.ssh or LaunchAgents. ssh -G, which
// connects nowhere and reads only the config it is given, checks what the block makes of each host.

const entry = fileURLToPath(new URL("../src/entry.js", import.meta.url))
const launcher = fileURLToPath(new URL("../../../bin/nurelcode", import.meta.url))
const ssh = ["/usr/bin/ssh", "/bin/ssh"].find((file) => existsSync(file))
const START = "# >>> nurelcode companion >>>"
const END = "# <<< nurelcode companion <<<"
const ORIGINAL = "Host build-box\n  HostName 10.237.29.42\n  User system\n\nHost *\n  ServerAliveInterval 30\n"

// A private home and a launchctl standing in for launchd: it records each call, and a job stays
// loaded from bootstrap until bootout, its pid 4242.
async function home(t, name = "h") {
  const root = await mkdtemp(`/tmp/nc-${name}-`)
  removeLast(t, root)
  const folder = path.join(root, "home")
  const bin = path.join(root, "bin")
  await Promise.all([folder, bin].map((item) => mkdir(item, { mode: 0o700 })))
  const calls = path.join(root, "launchctl.jsonl")
  const loaded = path.join(root, "loaded")
  await writeFile(path.join(bin, "launchctl"), `#!${process.execPath}
const fs = require("fs")
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n")
const loaded = fs.existsSync(${JSON.stringify(loaded)})
if (args[0] === "print") {
  if (!loaded) { console.error("Could not find service"); process.exit(113) }
  console.log("gui/501/co.nurel.nurelcode.companion = {\\n\\tstate = running\\n\\tpid = 4242\\n}")
} else if (args[0] === "bootstrap") {
  if (loaded) { console.error("Bootstrap failed: 5: Input/output error"); process.exit(5) }
  fs.writeFileSync(${JSON.stringify(loaded)}, args[2])
} else if (args[0] === "bootout") {
  fs.rmSync(${JSON.stringify(loaded)}, { force: true })
}
`, { mode: 0o755 })
  const env = { ...process.env, HOME: folder, PATH: `${bin}${path.delimiter}${process.env.PATH}`, NURELCODE_COMPANION_FAKE: root }
  const run = (...args) => new Promise((resolve) => execFile(process.execPath, [entry, "companion", ...args], { env }, (error, stdout, stderr) =>
    resolve({ code: error ? error.code : 0, stdout, stderr })))
  const launches = async () => (await readFile(calls, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line))
  return { root, home: folder, env, run, launches, config: path.join(folder, ".ssh", "config"), agent: path.join(folder, "Library", "LaunchAgents", "co.nurel.nurelcode.companion.plist") }
}

// What ssh makes of `host` with this config: its ControlMaster and ControlPath.
const resolved = (config, host) => new Promise((resolve, reject) => execFile(ssh, ["-G", "-F", config, host], (error, stdout) => {
  if (error) return reject(error)
  const read = Object.fromEntries(stdout.split("\n").map((line) => [line.slice(0, line.indexOf(" ")), line.slice(line.indexOf(" ") + 1)]))
  resolve({ master: read.controlmaster, path: read.controlpath })
}))

const backups = async (folder) => (await readdir(folder)).filter((name) => /\.nurelcode-.+\.bak$/.test(name)).sort()

test("install adds one marked block, backed up first and written through a dotfiles link; again it changes nothing, with more hosts it adds them in place; uninstall leaves the file exactly as it was", async (t) => {
  const box = await home(t)
  const dotfiles = path.join(box.root, "dotfiles")
  await mkdir(dotfiles)
  await mkdir(path.dirname(box.config), { mode: 0o700 })
  await writeFile(path.join(dotfiles, "ssh_config"), ORIGINAL, { mode: 0o644 })
  await symlink(path.join(dotfiles, "ssh_config"), box.config)
  const previousMask = process.umask(0o077)
  const installed = await box.run("install", "system@10.237.29.42").finally(() => process.umask(previousMask))
  assert.equal(installed.code, 0, installed.stderr)
  const block = (hosts) => [START, "# Added by nurelcode companion install; nurelcode companion uninstall removes it. ssh to these hosts",
    "# shares one connection, which NurelCode's Mac companion rides along on.", `Host ${hosts.join(" ")}`,
    "  ControlMaster auto", "  ControlPath ~/.ssh/nurelcode-%C", "  ControlPersist 10m", `Match final host ${hosts.join(",")}`,
    "  ControlMaster auto", "  ControlPath ~/.ssh/nurelcode-%C", "  ControlPersist 10m", END].join("\n")
  assert.equal(await readFile(box.config, "utf8"), `${ORIGINAL}${block(["10.237.29.42"])}\n`, "the block at the end, user@ dropped")
  assert.ok((await lstat(box.config)).isSymbolicLink(), "the link stays; the file it names changed")
  if (ssh) assert.equal((await resolved(box.config, "build-box")).master, "auto", "an alias whose HostName it is, the block last")
  assert.equal((await stat(path.join(dotfiles, "ssh_config"))).mode & 0o777, 0o644, "with the mode it had")
  const [backup] = await backups(dotfiles)
  assert.equal(await readFile(path.join(dotfiles, backup), "utf8"), ORIGINAL, "the backup holds the file as it was")
  assert.equal((await stat(path.join(dotfiles, backup))).mode & 0o777, 0o600)
  assert.match(installed.stdout, new RegExp(`^Added 10\\.237\\.29\\.42 to ~/\\.ssh/config, backed up first to .*${backup.replaceAll(".", "\\.")}\\.\n`))
  const again = await box.run("install", "10.237.29.42")
  assert.equal(again.code, 0, again.stderr)
  assert.equal(again.stdout, "Plain ssh carries the companion to 10.237.29.42. It restarted and starts at every login.\n", "nothing added, nothing to undo")
  assert.deepEqual(await backups(dotfiles), [backup], "nothing written, so nothing backed up")
  // The user keeps the block first: more hosts go into it there.
  await writeFile(path.join(dotfiles, "ssh_config"), `${block(["10.237.29.42"])}\n${ORIGINAL}`)
  assert.equal((await box.run("install", "gpu-box")).code, 0)
  const text = await readFile(box.config, "utf8")
  assert.equal(text, `${block(["10.237.29.42", "gpu-box"])}\n${ORIGINAL}`, "one block, where the user keeps it, naming both")
  assert.equal((await backups(dotfiles)).length, 2)
  if (ssh) {
    assert.deepEqual(await resolved(box.config, "10.237.29.42").then((found) => [found.master, path.basename(found.path).slice(0, 10)]), ["auto", "nurelcode-"], "as typed")
    assert.deepEqual(await resolved(box.config, "build-box").then((found) => [found.master, path.basename(found.path).slice(0, 10)]), ["auto", "nurelcode-"], "an alias whose HostName it is, the block first or last")
    assert.equal((await resolved(box.config, "elsewhere")).master, "false", "no other host")
  }
  const removed = await box.run("uninstall")
  assert.equal(removed.code, 0, removed.stderr)
  assert.equal(await readFile(box.config, "utf8"), ORIGINAL, "exactly the block is gone")
  assert.equal((await backups(dotfiles)).length, 3, "backed up before removing too")
  assert.equal(existsSync(box.agent), false)
  assert.match(removed.stdout, /Stopped the companion and removed ~\/Library\/LaunchAgents\/co\.nurel\.nurelcode\.companion\.plist/)
  assert.equal((await box.run("uninstall")).stdout.includes("has no nurelcode companion block"), true, "again: nothing to remove")
})

test("the LaunchAgent's PATH names this Node.js by a folder no upgrade removes when there is one, its versioned folder after it", async (t) => {
  const root = await mkdtemp("/tmp/nc-path-")
  removeLast(t, root)
  // nvm's folder names the version; a folder of links (as Homebrew's bin) names none.
  const versioned = path.join(root, "versions", `v${process.versions.node}`, "bin")
  const stable = path.join(root, "bin")
  const other = path.join(root, "other")
  await Promise.all([mkdir(versioned, { recursive: true }), mkdir(stable), mkdir(other)])
  await symlink(process.execPath, path.join(versioned, "node"))
  await symlink(process.execPath, path.join(stable, "node"))
  await writeFile(path.join(other, "node"), "#!/bin/sh\n", { mode: 0o755 })
  const execPath = path.join(versioned, "node")
  assert.deepEqual((await agentPath({ PATH: [versioned, other, stable].join(path.delimiter) }, execPath)).split(":").slice(0, 2), [stable, versioned])
  assert.equal((await agentPath({ PATH: versioned }, execPath)).split(":")[0], versioned, "without such a folder, the node's own comes first")
})

test("the LaunchAgent runs this checkout's launcher with the node that installed it, from login, kept alive; a second install replaces it; status reports it, each host and the sessions connected", async (t) => {
  const box = await home(t)
  assert.equal((await box.run("install", "10.237.29.42")).code, 0)
  assert.ok((await readFile(box.config, "utf8")).startsWith(`${START}\n`), "a config made where there was none")
  assert.equal((await stat(box.config)).mode & 0o777, 0o600)
  const plist = await readFile(box.agent, "utf8")
  const strings = [...plist.matchAll(/<key>(\w+)<\/key>\s*(?:<string>([^<]*)<\/string>|<(true)\/>|<array>\s*<string>([^<]*)<\/string>\s*<string>([^<]*)<\/string>)/g)]
    .map((match) => [match[1], match[2] ?? match[3] ?? [match[4], match[5]]])
  const { PATH: searched, ...rest } = Object.fromEntries(strings)
  assert.deepEqual(rest, {
    Label: "co.nurel.nurelcode.companion", ProgramArguments: [launcher, "companion"], RunAtLoad: "true", KeepAlive: "true", ProcessType: "Interactive",
    StandardOutPath: path.join(box.home, ".local", "state", "nurelcode", "mac-companion", "companion.log"),
    StandardErrorPath: path.join(box.home, ".local", "state", "nurelcode", "mac-companion", "companion.log"),
  })
  // Its PATH finds this node first, keeps its own folder, and then the usual places a Node.js is installed.
  const folders = searched.split(":")
  assert.equal(await realpath(path.join(folders[0], "node")), await realpath(process.execPath))
  assert.ok(folders.includes(path.dirname(process.execPath)))
  assert.ok(folders.includes("/opt/homebrew/bin") && folders.includes("/usr/local/bin"))
  assert.equal(folders.slice(-4).join(":"), "/usr/bin:/bin:/usr/sbin:/sbin")
  if (existsSync("/usr/bin/plutil")) {
    const lint = await new Promise((resolve) => execFile("/usr/bin/plutil", ["-lint", box.agent], (error, stdout) => resolve({ error, stdout })))
    assert.equal(lint.error, null, lint.stdout)
  }
  const uid = process.getuid()
  assert.deepEqual(await box.launches(), [["print", `gui/${uid}/co.nurel.nurelcode.companion`], ["bootstrap", `gui/${uid}`, box.agent]])
  const second = await box.run("install")
  assert.equal(second.code, 0, second.stderr)
  assert.equal(second.stdout, "Plain ssh carries the companion to 10.237.29.42. It restarted and starts at every login.\n", "alone, install restarts the companion for the hosts named already")
  assert.deepEqual((await box.launches()).slice(2).map((args) => args[0]), ["print", "bootout", "print", "bootstrap"], "the loaded one goes before the new one loads")
  // The companion the LaunchAgent would run, answering on its fixed socket, with one session connected.
  const companion = spawn(process.execPath, [entry, "companion"], { env: { ...box.env, NURELCODE_COMPANION_FAKE: box.root }, stdio: ["ignore", "pipe", "inherit"] })
  t.after(() => companion.kill("SIGKILL"))
  await once(companion.stdout, "data")
  const link = companionLink({ directory: path.join(box.home, ".local", "state", "nurelcode", "mac-companion"), hello: () => ({ host: "box", project: "/w/app" }) })
  t.after(() => link.close())
  assert.ok(await link.start())
  const status = await box.run("status")
  assert.equal(status.code, 0, status.stderr)
  assert.match(status.stdout, /at login {4}running \(pid 4242\), NurelCode [\w.-]+ answering \(~\/Library\/LaunchAgents\/co\.nurel\.nurelcode\.companion\.plist; its log: ~\/\.local\/state\/nurelcode\/mac-companion\/companion\.log\)/)
  assert.match(status.stdout, /ssh config {2}~\/\.ssh\/config names 10\.237\.29\.42/)
  if (ssh) assert.match(status.stdout, /10\.237\.29\.42 {2}shares its connection: the companion rides along/)
  assert.match(status.stdout, /connected {3}\/w\/app on box/)
  // A setting of the user's own, earlier in the config, wins: status says so.
  await writeFile(box.config, `Host 10.237.29.42\n  ControlPath none\n${await readFile(box.config, "utf8")}`)
  if (ssh) assert.match((await box.run("status")).stdout, /10\.237\.29\.42 {2}does not share its connection with the companion: a setting earlier in the config wins \(ControlMaster auto, ControlPath unset\)/)
  link.close()
  companion.kill("SIGTERM")
  await once(companion, "exit")
  // nvm removed the node that installed it, and its PATH has no other: status says what to do.
  if (!existsSync("/usr/bin/node") && !existsSync("/bin/node")) {
    await writeFile(box.agent, plist.replace(`<string>${searched}</string>`, "<string>/nonexistent/node-v1/bin:/usr/bin:/bin</string>"))
    assert.match((await box.run("status")).stdout, /at login {4}installed, but no Node\.js is on its PATH \(\/nonexistent\/node-v1\/bin:\/usr\/bin:\/bin\): the one it ran is gone: run nurelcode companion install again/)
    assert.match(await agentProblem(box.agent), /no Node\.js is on its PATH/, "doctor says so too")
  }
  await writeFile(box.agent, plist)
  assert.equal(await agentProblem(box.agent), undefined)
  assert.equal((await box.run("uninstall")).code, 0)
  const after = await box.run("status")
  assert.match(after.stdout, /at login {4}not installed: nurelcode companion install HOST… adds it/)
  assert.match(after.stdout, /has no nurelcode companion block/)
  assert.match(after.stdout, /connected {3}no NurelCode session/)
})

test("install refuses, writing nothing, without hosts, a host that is not one word of ssh config, a block the user broke, and a home too long for ssh's socket", async (t) => {
  const box = await home(t)
  const nothing = await box.run("install")
  assert.notEqual(nothing.code, 0)
  assert.match(nothing.stderr, /Name the hosts plain ssh should carry the companion to/)
  for (const host of ["box\n  ProxyCommand touch /tmp/x", "a b", "-oProxyCommand=x", "box#x", "'box'"]) {
    const refused = await box.run("install", host)
    assert.notEqual(refused.code, 0, host)
    assert.match(refused.stderr, /is not a host name or an ssh host pattern/)
  }
  assert.equal(existsSync(box.config), false)
  await mkdir(path.dirname(box.config), { mode: 0o700 })
  await writeFile(box.config, `${ORIGINAL}${START}\nHost box\n`)
  const broken = await box.run("install", "box")
  assert.match(broken.stderr, /has "# >>> nurelcode companion >>>" without "# <<< nurelcode companion <<<": mend or remove that block by hand/)
  assert.equal(await readFile(box.config, "utf8"), `${ORIGINAL}${START}\nHost box\n`)
  assert.match((await box.run("uninstall")).stderr, /mend or remove that block by hand/, "nor removed by guessing")
  const long = await home(t, "x".repeat(40))
  const tooLong = await long.run("install", "box")
  assert.match(tooLong.stderr, /macOS allows 103 bytes in a socket's path, and your home folder's path is too long for it/)
  assert.equal(existsSync(long.config), false)
  assert.equal(existsSync(long.agent), false)
  assert.deepEqual(await box.launches(), [], "launchctl never ran")
})

test("uninstall HOST removes that host alone, backed up first, and the companion runs on; a host the block does not name is refused, naming those it does; the last host takes the block and the LaunchAgent; status shows each host's remove command; the user's own lines stay byte for byte", async (t) => {
  const box = await home(t)
  const folder = path.dirname(box.config)
  await mkdir(folder, { mode: 0o700 })
  await writeFile(box.config, ORIGINAL, { mode: 0o600 })
  const real = await realpath(folder)
  // The text before each change, which the backup made for that change holds.
  const before = []
  const change = async (...args) => {
    before.push(await readFile(box.config, "utf8"))
    const result = await box.run(...args)
    assert.equal(result.code, 0, result.stderr)
    const file = path.join(real, (await backups(folder)).at(-1))
    return { ...result, backup: file.startsWith(`${box.home}/`) ? `~${file.slice(box.home.length)}` : file }
  }
  const first = await change("install", "system@10.237.29.42")
  assert.equal(first.stdout, `Added 10.237.29.42 to ~/.ssh/config, backed up first to ${first.backup}.
Plain ssh carries the companion to 10.237.29.42. It started and starts at every login.
Next: reconnect ssh to 10.237.29.42; a connection open before now does not carry it.
Undo: nurelcode companion uninstall 10.237.29.42
`)
  const second = await change("install", "gpu-box")
  assert.equal(second.stdout, `Added gpu-box to ~/.ssh/config, backed up first to ${second.backup}.
Plain ssh carries the companion to 10.237.29.42, gpu-box. It restarted and starts at every login.
Next: reconnect ssh to gpu-box; a connection open before now does not carry it.
Undo: nurelcode companion uninstall gpu-box
`)
  // Lines of the user's own after the block too, the last without a newline.
  const tail = "Host tail\n  Port 2222"
  await writeFile(box.config, `${await readFile(box.config, "utf8")}${tail}`)
  const both = await readFile(box.config, "utf8")
  const status = await box.run("status")
  assert.equal(status.code, 0, status.stderr)
  assert.match(status.stdout, /\n {2}ssh config {2}~\/\.ssh\/config names 10\.237\.29\.42, gpu-box\n {4}10\.237\.29\.42 {2}.+\n {18}nurelcode companion uninstall 10\.237\.29\.42 removes it\n {4}gpu-box {7}.+\n {18}nurelcode companion uninstall gpu-box removes it\n/)
  const count = (await backups(folder)).length
  const launched = (await box.launches()).length
  for (const args of [["elsewhere"], ["gpu-box", "elsewhere"]]) {
    const refused = await box.run("uninstall", ...args)
    assert.notEqual(refused.code, 0, args.join(" "))
    assert.match(refused.stderr, /elsewhere is not a companion host; plain ssh carries it to 10\.237\.29\.42, gpu-box \(nurelcode companion uninstall HOST removes one, alone all of them\)/)
  }
  assert.equal(await readFile(box.config, "utf8"), both, "refused, nothing written")
  assert.equal((await backups(folder)).length, count, "nor backed up")
  const removed = await change("uninstall", "gpu-box")
  assert.equal(removed.stdout, `Removed gpu-box from ~/.ssh/config, backed up first to ${removed.backup}.
Plain ssh carries the companion to 10.237.29.42; it keeps running.
A connection to gpu-box open now carries it until that connection closes.
Undo: nurelcode companion install gpu-box
`)
  const block = [START, "# Added by nurelcode companion install; nurelcode companion uninstall removes it. ssh to these hosts",
    "# shares one connection, which NurelCode's Mac companion rides along on.", "Host 10.237.29.42",
    "  ControlMaster auto", "  ControlPath ~/.ssh/nurelcode-%C", "  ControlPersist 10m", "Match final host 10.237.29.42",
    "  ControlMaster auto", "  ControlPath ~/.ssh/nurelcode-%C", "  ControlPersist 10m", END].join("\n")
  assert.equal(await readFile(box.config, "utf8"), `${ORIGINAL}${block}\n${tail}`, "the other host left in both its Host and Match lines, every other line as it was")
  assert.equal((await box.launches()).length, launched, "the companion kept running: launchctl never ran")
  assert.ok(existsSync(box.agent))
  if (ssh) {
    assert.equal((await resolved(box.config, "gpu-box")).master, "false", "ssh to the removed host shares no connection")
    assert.equal((await resolved(box.config, "10.237.29.42")).master, "auto")
    assert.equal((await resolved(box.config, "build-box")).master, "auto", "an alias whose HostName it is, through Match")
  }
  const last = await change("uninstall", "system@10.237.29.42")
  assert.equal(last.stdout, `Removed 10.237.29.42 and the nurelcode companion block from ~/.ssh/config, backed up first to ${last.backup}.
Stopped the companion and removed ~/Library/LaunchAgents/co.nurel.nurelcode.companion.plist.
Undo: nurelcode companion install 10.237.29.42
`)
  assert.equal(await readFile(box.config, "utf8"), `${ORIGINAL}${tail}`, "the user's own lines, byte for byte")
  assert.equal(existsSync(box.agent), false)
  assert.deepEqual((await box.launches()).slice(launched).map((args) => args[0]), ["print", "bootout", "print"], "the companion stopped")
  const saved = await backups(folder)
  assert.equal(before.length, 4)
  assert.equal(saved.length, 3, "every change backed up, the newest three kept")
  assert.deepEqual(await Promise.all(saved.map((name) => readFile(path.join(folder, name), "utf8"))), before.slice(-3), "each backup holds the file as it was before that change")
  const gone = await box.run("uninstall", "10.237.29.42")
  assert.notEqual(gone.code, 0)
  assert.match(gone.stderr, /10\.237\.29\.42 is not a companion host; ~\/\.ssh\/config has no nurelcode companion block/)
  assert.equal(await readFile(box.config, "utf8"), `${ORIGINAL}${tail}`)
})

test("printed Undo commands preserve ssh host patterns when pasted into a shell", async (t) => {
  const box = await home(t)
  await Promise.all(["lab-one", "lab-two"].map((name) => writeFile(path.join(box.root, name), "")))
  // The printed command runs a recorder, never the installed NurelCode or a real uninstall.
  await writeFile(path.join(box.root, "bin", "nurelcode"), `#!${process.execPath}
process.stdout.write(JSON.stringify(process.argv.slice(2)))
`, { mode: 0o755 })
  const installed = await box.run("install", "lab-*")
  const removed = await box.run("uninstall", "lab-*")
  assert.equal(installed.code, 0, installed.stderr)
  assert.equal(removed.code, 0, removed.stderr)
  for (const [name, result, args] of [["undo install", installed, ["companion", "uninstall", "lab-*"]],
    ["undo uninstall", removed, ["companion", "install", "lab-*"]]]) {
    await t.test(name, async () => {
      const command = result.stdout.split("\n").find((line) => line.startsWith("Undo: "))?.slice(6)
      assert.ok(command, "the actual CLI output supplies an Undo command")
      const output = await new Promise((resolve) => execFile("/bin/sh", ["-c", command], { cwd: box.root, env: box.env },
        (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })))
      assert.equal(output.code, 0, output.stderr)
      assert.deepEqual(JSON.parse(output.stdout), args, "the host pattern must arrive literally, regardless of matching local files")
    })
  }
})

test("install and uninstall keep every byte of the user's own lines, though they are not UTF-8, and the backup is the file byte for byte", async (t) => {
  const box = await home(t)
  const folder = path.dirname(box.config)
  await mkdir(folder, { mode: 0o700 })
  // A Latin-1 é, a lone continuation byte, a lead byte without its follower, 0xFF, and CRLF line ends.
  const original = Buffer.concat([Buffer.from("# Caf"), Buffer.from([0xe9]), Buffer.from("\r\nHost old-box\r\n  User r"), Buffer.from([0x80, 0xc3, 0x28, 0xff]), Buffer.from("\n")])
  await writeFile(box.config, original, { mode: 0o600 })
  const installed = await box.run("install", "gpu-box")
  assert.equal(installed.code, 0, installed.stderr)
  const [backup] = await backups(folder)
  assert.ok((await readFile(path.join(folder, backup))).equals(original), "the backup is the file as it was, byte for byte")
  const written = await readFile(box.config)
  assert.ok(written.subarray(0, original.length).equals(original), "the user's lines as they were, the block after them")
  assert.ok(written.subarray(original.length).toString("latin1").startsWith(START))
  const removed = await box.run("uninstall")
  assert.equal(removed.code, 0, removed.stderr)
  assert.ok((await readFile(box.config)).equals(original), "the block gone, every other byte as it was")
})

test("installs run at the same time keep each other's hosts: one waits for the other", async (t) => {
  const box = await home(t)
  await mkdir(path.dirname(box.config), { mode: 0o700 })
  await writeFile(box.config, ORIGINAL)
  const hosts = ["a-box", "b-box", "c-box", "d-box", "e-box"]
  const runs = await Promise.all(hosts.map((host) => box.run("install", host)))
  runs.forEach((result) => assert.equal(result.code, 0, result.stderr))
  const text = await readFile(box.config, "utf8")
  assert.deepEqual(/^Host (.*)$/m.exec(text.slice(text.indexOf(START)))[1].split(" ").sort(), hosts)
  assert.ok(text.startsWith(ORIGINAL))
})

test("install keeps the newest three backups of the config, always the one it just wrote, and no file of the user's", async (t) => {
  const box = await home(t)
  const folder = path.dirname(box.config)
  await mkdir(folder, { mode: 0o700 })
  await writeFile(box.config, ORIGINAL)
  const old = ["2020-01-01T00-00-00-000Z", "2020-01-02T00-00-00-000Z", "2020-01-03T00-00-00-000Z", "2020-01-04T00-00-00-000Z"].map((stamp) => `config.nurelcode-${stamp}.bak`)
  await Promise.all([...old, "config.bak", "config.nurelcode-mine.bak"].map((name) => writeFile(path.join(folder, name), "old\n")))
  assert.equal((await box.run("install", "gpu-box")).code, 0)
  const kept = await backups(folder)
  assert.equal(kept.length, 4, `three of install's and the user's own: ${kept}`)
  assert.deepEqual(kept.filter((name) => old.includes(name)), old.slice(-2), "the newest of those before")
  assert.ok(existsSync(path.join(folder, "config.bak")) && kept.includes("config.nurelcode-mine.bak"), "a backup install did not name is the user's")
  // A clock set back makes the new backup sort first: it stays all the same.
  const future = ["2099-01-01T00-00-00-000Z", "2099-01-02T00-00-00-000Z", "2099-01-03T00-00-00-000Z"].map((stamp) => `config.nurelcode-${stamp}.bak`)
  await Promise.all(future.map((name) => writeFile(path.join(folder, name), "later\n")))
  const before = new Set(await backups(folder))
  assert.equal((await box.run("install", "cpu-box")).code, 0)
  const now = await backups(folder)
  const written = now.filter((name) => !before.has(name))
  assert.equal(written.length, 1, "the one just written stays")
  assert.deepEqual(now.filter((name) => name !== "config.nurelcode-mine.bak").sort(), [...written, ...future.slice(-2)].sort())
})
