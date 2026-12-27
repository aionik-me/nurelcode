import net from "node:net"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { chmod, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { peer } from "./companion.js"
import { macDirectory } from "./companion-server.js"
import { SHARED_PREFIX, liveCompanions } from "./companion-ssh.js"
import { escapeRegExp } from "./escape-regexp.js"
import { withLock } from "./lock.js"

// nurelcode companion install, uninstall and status, on the user's Mac: what lets plain ssh carry the
// companion, written only when the user runs install and removed exactly by uninstall. A LaunchAgent
// serves the companion from login (nurelcode companion, src/companion-ssh.js), and one marked block in
// ~/.ssh/config makes ssh to the hosts the user names share its connection (ControlMaster) where the
// companion rides along on it, as nurelcode ssh does on its own: forwarding its socket into that host
// and the ports of services opened there. Nothing else in the config is touched, and the companion
// reaches only the hosts named, as nurelcode ssh reaches only the one it connects to.

export const LABEL = "co.nurel.nurelcode.companion"
const START = "# >>> nurelcode companion >>>"
const END = "# <<< nurelcode companion <<<"
// What ssh accepts as a host pattern, one word: no spaces, quotes or anything else ssh_config parses.
const PATTERN = /^!?[\w.*?:%-]+$/
// ssh binds its shared connection under the ControlPath plus "." and 16 characters first, and macOS
// allows 103 bytes and a NUL in a socket's path; %C is 40 hexadecimal digits.
const SOCKET_PATH_LIMIT = 103
// How many of its backups of ~/.ssh/config install keeps, the newest.
const BACKUPS_KEPT = 3

/**
 * nurelcode companion install [HOST…]: adds the hosts to the ssh config block (made when there is none,
 * the file backed up before every change) and (re)starts the companion's LaunchAgent. Without hosts it
 * only restarts the LaunchAgent for those the block names already, as after NurelCode moved.
 */
export async function installCompanion(args, env = process.env) {
  requireMac(env)
  const hosts = args.map(hostPattern)
  return changing(async () => {
    const config = await readConfig()
    const present = blockHosts(config.text)
    if (!hosts.length && !present.length) throw new Error("Name the hosts plain ssh should carry the companion to: nurelcode companion install HOST… (as you type them after ssh)")
    const added = [...new Set(hosts)].filter((host) => !present.includes(host))
    const wanted = [...present, ...added]
    const shared = `${homedir()}/.ssh/${SHARED_PREFIX}`
    if (Buffer.byteLength(shared) + 40 + 17 > SOCKET_PATH_LIMIT) throw new Error(`ssh could not share connections at ${shared}…: macOS allows ${SOCKET_PATH_LIMIT} bytes in a socket's path, and your home folder's path is too long for it`)
    const program = launcher()
    const text = withBlock(config.text, wanted)
    const backup = text === config.text ? undefined : await writeConfig(config, text)
    const agent = await startAgent(program)
    const saved = backup ? `, backed up first to ${shown(backup)}` : " (a new file)"
    process.stdout.write([
      // A block the user edited by hand is written again as install writes it, even with no host added.
      added.length ? `Added ${added.join(", ")} to ${shown(config.file)}${saved}.` : backup !== undefined ? `Rewrote the nurelcode companion block in ${shown(config.file)}${saved}.` : undefined,
      `Plain ssh carries the companion to ${wanted.join(", ")}. It ${agent.restarted ? "restarted" : "started"} and starts at every login.`,
      added.some((host) => /[*?]/.test(host)) ? "A pattern reaches every host it matches, git hosts included." : undefined,
      added.length ? `Next: reconnect ssh to ${added.join(", ")}; a connection open before now does not carry it.` : undefined,
      added.length ? `Undo: nurelcode companion uninstall ${typed(added)}` : undefined,
    ].filter(Boolean).join("\n") + "\n")
  })
}

/**
 * nurelcode companion uninstall [HOST…]: removes the hosts from the ssh config block (the file backed
 * up first), leaving every other line as it was, while the companion keeps running for the others. A
 * host the block does not name is refused. Without hosts, or with the last ones, it removes the block
 * and stops the LaunchAgent and removes its file.
 */
export async function uninstallCompanion(args, env = process.env) {
  requireMac(env)
  const hosts = [...new Set(args.map(hostPattern))]
  return changing(async () => {
    const config = await readConfig()
    const present = blockHosts(config.text)
    const unknown = hosts.filter((host) => !present.includes(host))
    if (unknown.length) throw new Error(`${unknown.join(", ")} ${unknown.length > 1 ? "are" : "is"} not a companion host; ${present.length ? `plain ssh carries it to ${present.join(", ")} (nurelcode companion uninstall HOST removes one, alone all of them)` : `${shown(config.file)} has no nurelcode companion block`}`)
    const remaining = present.filter((host) => !hosts.includes(host))
    // The companion rides along on every connection ssh shares in ~/.ssh, whatever the block names, so
    // restarting it would only ride along again on one open to a removed host: that one ends on its own.
    if (hosts.length && remaining.length) {
      const backup = await writeConfig(config, withBlock(config.text, remaining))
      return void process.stdout.write([
        `Removed ${hosts.join(", ")} from ${shown(config.file)}, backed up first to ${shown(backup)}.`,
        `Plain ssh carries the companion to ${remaining.join(", ")}; it keeps running.`,
        `A connection to ${hosts.join(", ")} open now carries it until that connection closes.`,
        `Undo: nurelcode companion install ${typed(hosts)}`,
      ].join("\n") + "\n")
    }
    const text = withoutBlock(config.text)
    const file = agentFile()
    const loaded = (await launchctl(["print", agentTarget()])).code === 0
    if (loaded) await stopAgent()
    const had = existsSync(file)
    await rm(file, { force: true })
    const backup = text === config.text ? undefined : await writeConfig(config, text)
    process.stdout.write([
      backup ? `Removed ${present.length ? `${present.join(", ")} and ` : ""}the nurelcode companion block from ${shown(config.file)}, backed up first to ${shown(backup)}.` : `${shown(config.file)} has no nurelcode companion block.`,
      loaded || had ? `Stopped the companion and removed ${shown(file)}.` : "The companion's LaunchAgent was not installed.",
      present.length ? `Undo: nurelcode companion install ${typed(present)}` : undefined,
    ].filter(Boolean).join("\n") + "\n")
  })
}

// Hosts as a command the user pastes into a shell takes them: a pattern (lab-*) quoted, so the shell
// passes it as it is instead of the local files it matches.
const typed = (hosts) => hosts.map((host) => /^[\w@%+=:,./-]+$/.test(host) ? host : `'${host.replaceAll("'", "'\\''")}'`).join(" ")

/**
 * nurelcode companion status: the LaunchAgent (installed, running, answering), the ssh config block
 * and, per host it names, whether ssh shares its connection there (ssh -G) and the command that removes
 * it, and the NurelCode sessions connected to this Mac's companions.
 */
export async function companionStatus(args) {
  if (args.length) throw new Error("Use nurelcode companion status")
  const file = agentFile()
  const printed = await launchctl(["print", agentTarget()])
  const pid = /^\s*pid = (\d+)/m.exec(printed.stdout)?.[1]
  // What the LaunchAgent runs: the launcher, and a node on its PATH (an nvm upgrade removes one).
  const problem = await agentProblem(file)
  const answer = await probe(path.join(macDirectory(), "companion.sock"))
  const config = await readConfig()
  const hosts = blockHosts(config.text)
  const width = Math.max(0, ...hosts.map((host) => host.length))
  const checks = await Promise.all(hosts.map((host) => sharing(config.file, host)))
  const companions = await liveCompanions(macDirectory())
  companions.forEach((companion) => companion.link.close())
  const sessions = companions.flatMap((companion) => companion.sessions.map((session) => `${session.project || "NurelCode"} on ${session.host}${companion.destination ? ` (nurelcode ssh ${companion.destination})` : ""}`))
  const agent = !existsSync(file) ? "not installed: nurelcode companion install HOST… adds it"
    : problem ? `installed, but ${problem}: run nurelcode companion install again`
    : printed.code !== 0 ? `installed but not loaded: nurelcode companion install starts it (${shown(file)})`
    : `${pid ? `running (pid ${pid})` : "loaded, not running"}${answer ? `, NurelCode ${answer.version} answering` : ", not answering"} (${shown(file)}; its log: ${shown(path.join(macDirectory(), "companion.log"))})`
  process.stdout.write([
    "Mac companion",
    `  at login    ${agent}`,
    `  ssh config  ${hosts.length ? `${shown(config.file)} names ${hosts.join(", ")}` : `${shown(config.file)} has no nurelcode companion block: nurelcode companion install HOST… adds one`}`,
    ...hosts.flatMap((host, index) => [`    ${host.padEnd(width)}  ${checks[index]}`, `    ${" ".repeat(width)}  nurelcode companion uninstall ${typed([host])} removes it`]),
    `  connected   ${sessions.length ? sessions.join("\n              ") : "no NurelCode session"}`,
  ].join("\n") + "\n")
}

/**
 * The hosts the ssh config block names, for nurelcode ssh's hint: [] without a block.
 */
export async function installedHosts() {
  return blockHosts((await readConfig()).text)
}

// Runs one install or uninstall at a time on this Mac (src/lock.js): each reads the config, changes it
// and writes it whole, and restarts the LaunchAgent, so two at once would each drop the hosts the
// other added. The lock waits out a launchctl that takes its time, never a holder that has ended.
async function changing(action) {
  await mkdir(macDirectory(), { recursive: true, mode: 0o700 })
  return withLock(path.join(macDirectory(), "install.lock"), action, { timeoutMs: 120000 })
}

function requireMac(env) {
  if (process.platform !== "darwin" && !env.NURELCODE_COMPANION_FAKE) throw new Error("nurelcode companion install runs on your Mac: the companion uses its clipboard, Preview and browser")
}

// A host as ssh_config's Host and Match host take it: user@ dropped (ssh matches the host alone).
function hostPattern(arg) {
  const host = arg.replace(/^[^@]*@/, "")
  if (!PATTERN.test(host) || host.startsWith("-")) throw new Error(`${arg} is not a host name or an ssh host pattern`)
  return host
}

// Host matches the name typed after ssh; Match final host the HostName an alias of the user's leads
// to, wherever the block is, since ssh reads the config again once it knows that name. The first value
// ssh finds wins, so a setting of the user's own for these hosts earlier in the config stays theirs.
function block(hosts) {
  const settings = ["  ControlMaster auto", `  ControlPath ~/.ssh/${SHARED_PREFIX}%C`, "  ControlPersist 10m"]
  return `${[START,
    "# Added by nurelcode companion install; nurelcode companion uninstall removes it. ssh to these hosts",
    "# shares one connection, which NurelCode's Mac companion rides along on.",
    `Host ${hosts.join(" ")}`, ...settings,
    `Match final host ${hosts.join(",")}`, ...settings,
    END].join("\n")}\n`
}

// Where the block's lines are: { start, end } (line indexes), or undefined when there is none. A start
// without its end is the user's to mend: nothing is guessed.
function blockLines(lines) {
  const start = lines.findIndex((line) => line.trim() === START)
  if (start < 0) return undefined
  const end = lines.findIndex((line, index) => index > start && line.trim() === END)
  if (end < 0) throw new Error(`~/.ssh/config has "${START}" without "${END}": mend or remove that block by hand`)
  return { start, end }
}

function blockHosts(text) {
  const lines = (text ?? "").split("\n")
  const found = blockLines(lines)
  if (!found) return []
  return lines.slice(found.start, found.end).find((line) => /^Host\s/.test(line))?.trim().split(/\s+/).slice(1) ?? []
}

// The text with the block for `hosts`: in place of the one there, wherever the user keeps it, else
// at the end.
function withBlock(text, hosts) {
  const lines = (text ?? "").split("\n")
  const found = blockLines(lines)
  if (found) return [...lines.slice(0, found.start), block(hosts).trimEnd(), ...lines.slice(found.end + 1)].join("\n")
  return `${text && !text.endsWith("\n") ? `${text}\n` : text ?? ""}${block(hosts)}`
}

function withoutBlock(text) {
  if (text === undefined) return undefined
  const lines = text.split("\n")
  const found = blockLines(lines)
  if (!found) return text
  return [...lines.slice(0, found.start), ...lines.slice(found.end + 1)].join("\n")
}

// ~/.ssh/config: { file, real, text } (text undefined when there is none). A link, as a dotfiles
// checkout makes, is written through: the file it names changes and the link stays. The text is its
// bytes one character each (latin1), written back the same way: a user's line in Latin-1 or any
// bytes that are not UTF-8 stays byte for byte, and the block, which is ASCII, reads as it is.
async function readConfig() {
  const file = path.join(homedir(), ".ssh", "config")
  const real = await realpath(file).catch(() => file)
  return { file, real, text: await readFile(real, "latin1").catch((error) => { if (error.code === "ENOENT") return undefined; throw error }) }
}

// Writes the config's new text in one step (a file beside it, renamed over it) with the mode it had;
// resolves the backup of the text it had, or "" when there was no file to back up. Only the newest
// BACKUPS_KEPT of install's backups stay, the one just written always among them (a clock set back
// would sort it first).
async function writeConfig(config, text) {
  const folder = path.dirname(config.real)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const backup = config.text === undefined ? "" : `${config.real}.nurelcode-${stamp}.bak`
  if (backup) await writeFile(backup, config.text, { encoding: "latin1", mode: 0o600, flag: "wx" })
  const mode = config.text === undefined ? 0o600 : (await stat(config.real)).mode & 0o777
  const temporary = `${config.real}.nurelcode-${process.pid}.tmp`
  // Created no wider than the mode, which the umask may narrow further: chmod sets it exactly.
  await writeFile(temporary, text, { encoding: "latin1", mode })
  await chmod(temporary, mode)
  await rename(temporary, config.real)
  if (!backup) return backup
  const ours = new RegExp(`^${escapeRegExp(path.basename(config.real))}\\.nurelcode-\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d-\\d{3}Z\\.bak$`)
  const older = (await readdir(folder)).filter((name) => ours.test(name) && name !== path.basename(backup)).sort().reverse()
  await Promise.all(older.slice(BACKUPS_KEPT - 1).map((name) => rm(path.join(folder, name), { force: true })))
  return backup
}

const agentFile = () => path.join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`)
const agentTarget = () => `gui/${process.getuid()}/${LABEL}`

// This checkout's launcher, which runs node from PATH: the node that ran install comes first there.
function launcher() {
  const file = fileURLToPath(new URL("../../../bin/nurelcode", import.meta.url))
  if (!existsSync(file)) throw new Error(`${file} is missing: install the companion from a NurelCode checkout`)
  return file
}

// Writes the LaunchAgent and loads it in this user's login session, replacing one loaded already
// (which launchd lets go of in its own time, so the new one waits until it has).
async function startAgent(program) {
  const file = agentFile()
  const log = path.join(macDirectory(), "companion.log")
  await mkdir(path.dirname(file), { recursive: true })
  await mkdir(macDirectory(), { recursive: true, mode: 0o700 })
  await writeFile(file, plist({ program, path: await agentPath(), log }), { mode: 0o644 })
  const restarted = (await launchctl(["print", agentTarget()])).code === 0
  if (restarted) await stopAgent()
  const loaded = await launchctl(["bootstrap", `gui/${process.getuid()}`, file])
  if (loaded.code !== 0) throw new Error(`launchctl did not start the companion: ${loaded.stderr.trim() || `exit ${loaded.code}`}`)
  return { file, restarted }
}

async function stopAgent() {
  await launchctl(["bootout", agentTarget()])
  const end = Date.now() + 5000
  while ((await launchctl(["print", agentTarget()])).code === 0) {
    if (Date.now() > end) throw new Error(`launchctl did not stop ${LABEL} within 5 s`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/**
 * The PATH the LaunchAgent runs the launcher with, which finds node on it. Not only the folder of the
 * node running now (nvm's is named by its version, which an upgrade removes, and launchd would then
 * restart a companion that cannot start for good, KeepAlive): first a folder on this PATH whose node
 * is this same Node.js under a name no upgrade changes (Homebrew's /opt/homebrew/bin), then this
 * node's own folder, then the usual places a Node.js is installed and the system's.
 */
export async function agentPath(env = process.env, execPath = process.execPath) {
  const real = await realpath(execPath).catch(() => execPath)
  const searched = (env.PATH ?? "").split(path.delimiter).filter((folder) => path.isAbsolute(folder) && !folder.includes(process.versions.node))
  const stable = (await Promise.all(searched.map(async (folder) => await realpath(path.join(folder, "node")).catch(() => undefined) === real ? folder : undefined))).find(Boolean)
  return [...new Set([stable, path.dirname(execPath), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].filter(Boolean))].join(":")
}

/**
 * What is wrong with the installed LaunchAgent, in one line, or undefined: the launcher it runs is
 * gone, or no folder on its PATH holds a node (an nvm upgrade removed the one it named). doctor and
 * companion status say it; nurelcode companion install writes it again.
 */
export async function agentProblem(file = agentFile()) {
  const text = await readFile(file, "utf8").catch(() => "")
  if (!text) return undefined
  const program = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)</.exec(text)?.[1]
  const folders = unxml(/<key>PATH<\/key>\s*<string>([^<]*)</.exec(text)?.[1] ?? "").split(":").filter(Boolean)
  if (program && !existsSync(unxml(program))) return `${unxml(program)} is gone`
  if (!folders.some((folder) => existsSync(path.join(folder, "node")))) return `no Node.js is on its PATH (${folders.join(":")}): the one it ran is gone`
}

// The companion from login, kept running; Interactive, since it answers copies and pastes as they happen.
function plist({ program, path: searched, log }) {
  const string = (value) => `<string>${value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</string>`
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${string(LABEL)}
  <key>ProgramArguments</key>
  <array>
    ${string(program)}
    ${string("companion")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    ${string(searched)}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  ${string("Interactive")}
  <key>StandardOutPath</key>
  ${string(log)}
  <key>StandardErrorPath</key>
  ${string(log)}
</dict>
</plist>
`
}

const unxml = (value) => value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")

// launchctl's answer: { code, stdout, stderr }, never a rejection.
function launchctl(args) {
  return new Promise((resolve) => execFile("launchctl", args, { timeout: 15000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) =>
    resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: String(stdout ?? ""), stderr: String(stderr || error?.message || "") })))
}

// Whether ssh to `host` shares its connection where the companion rides along, as ssh -G reads the
// config (it connects nowhere). A pattern stands for many hosts and is not looked up.
function sharing(file, host) {
  if (/[*?!]/.test(host)) return Promise.resolve("a pattern: every host it matches shares its connection")
  return new Promise((resolve) => execFile("ssh", ["-G", "-F", file, host], { timeout: 15000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
    if (error) return resolve(`ssh -G could not read the config: ${String(stderr).trim() || error.message}`)
    const read = Object.fromEntries(stdout.split("\n").map((line) => [line.slice(0, line.indexOf(" ")), line.slice(line.indexOf(" ") + 1)]))
    if (read.controlmaster === "auto" && path.basename(read.controlpath ?? "").startsWith(SHARED_PREFIX)) return resolve("shares its connection: the companion rides along")
    resolve(`does not share its connection with the companion: a setting earlier in the config wins (ControlMaster ${read.controlmaster ?? "unset"}, ControlPath ${read.controlpath ?? "unset"})`)
  }))
}

// The companion's hello on its fixed socket ({ version }), or undefined when nothing answers within 1 s.
function probe(file) {
  return new Promise((resolve) => {
    const socket = net.connect(file)
    const timer = setTimeout(() => {
      socket.destroy()
      resolve(undefined)
    }, 1000)
    socket.once("error", () => {
      clearTimeout(timer)
      resolve(undefined)
    })
    socket.once("connect", () => {
      const link = peer(socket)
      link.request("hello", { role: "probe" }, { timeout: 1000 }).then((reply) => reply, () => undefined).then((reply) => {
        clearTimeout(timer)
        link.close()
        resolve(reply)
      })
    })
  })
}

// A path as the user knows it: ~ for their home folder.
const shown = (file) => file.startsWith(`${homedir()}/`) ? `~${file.slice(homedir().length)}` : file
