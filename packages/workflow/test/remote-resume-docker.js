import { execFile, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { RUNTIME } from "../src/engine/index.js"

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`Remote resume check over a real ssh connection (Docker, Python 3 + POSIX PTY, ssh required).
Usage: node test/remote-resume-docker.js
Builds the Linux image of test/remote-docker.js (runtime ${RUNTIME.version} from npm, network needed the
first time) and runs sshd in it, published on 127.0.0.1 only, with nurelcode installed for its user and a
fixture model server on its loopback. From this machine, nurelcode remote signs in with a throwaway key
made for the run and attaches the real terminal UI. It must: draw a frame at once and never leave the
screen blank for more than about a second while it attaches, show the sidebar as this machine's setting
has it (the container's says hide, which it keeps), follow the terminal's width as it narrows and widens
(the sidebar going below 121 columns), hide and show the sidebar with Ctrl+X B, chat, reconnect on its
own after the installation updates and the connection drops, at once and with the message being typed back in the chat
prompt, start the host again when it is killed in the middle of
main's turn and come back on that session in the sidebar and width it had, saying main's turn was
interrupted, and resume it with Ctrl+X I. Its Files panel (/files) must then list the container's
project, open notes.txt there for editing and save an edit with Ctrl+S, create a new file with Ctrl+N
and a new folder with Ctrl+F, each read back in the container with docker exec, and close with Ctrl+W
to the chat, which takes the keys again, with no message stored and no turn started. The runtime's name
must never show. Attached again with no look carried (this machine's saved none), in a 236x65 window,
the sidebar is hidden as the container saved it, the chat names Ctrl+X B, which shows it and hides it
again.
No model is used and nothing outside the container is reached. The container and image are removed
after the run; the screens and summary.json stay as evidence. npm test never runs it.`)
  process.exit(0)
}
if (process.argv.length > 2) throw new Error("Use no arguments, or --help")

const execute = promisify(execFile)
// Short: ssh's control sockets live in the Mac side's home, within macOS's 104 bytes.
const root = await realpath(await mkdtemp("/tmp/nrr-"))
const evidence = path.join(root, "evidence")
const id = randomBytes(4).toString("hex")
const image = `nurelcode-remote-check:${id}`
const container = `nurelcode-remote-resume-${id}`
const port = await freePort()
const state = { child: undefined }
for (const name of ["SIGINT", "SIGTERM"]) process.on(name, () => state.child?.kill(name))
console.log(`Evidence: ${evidence}`)
await mkdir(evidence)
try {
  await cp(fileURLToPath(new URL("../", import.meta.url)), path.join(root, "context/nurelcode/packages/workflow"), { recursive: true, filter: (source) => !source.split(path.sep).includes("node_modules") })
  for (const file of ["package.json", "bin/nurelcode"]) await cp(fileURLToPath(new URL(`../../../${file}`, import.meta.url)), path.join(root, "context/nurelcode", file))
  await run("docker", ["build", "--quiet", "--tag", image, "--build-arg", `RUNTIME_VERSION=${RUNTIME.version}`, "--file", fileURLToPath(new URL("./fixtures/remote-docker/Dockerfile", import.meta.url)), path.join(root, "context")], 900000)
  // A key made for this run alone; no key or ssh setting of this machine's user is read.
  const key = path.join(root, "key")
  await run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "nurelcode-remote-resume", "-f", key], 30000)
  await run("docker", ["run", "--detach", "--init", "--user", "root", "--name", container, "--env", `AUTHORIZED_KEY=${(await readFile(`${key}.pub`, "utf8")).trim()}`,
    "--publish", `127.0.0.1:${port}:22`, image, "sh", "-c", "node /nurelcode/packages/workflow/test/fixtures/remote-resume/host.js && exec /usr/sbin/sshd -D -e"], 60000)
  const ssh = ["-p", String(port), "-F", "/dev/null", "-i", key, "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", `UserKnownHostsFile=${path.join(root, "known_hosts")}`,
    "-o", "StrictHostKeyChecking=accept-new", "-o", "LogLevel=ERROR"]
  await signsIn(ssh)
  // nurelcode remote's environment, for the driver to start it in (docker keeps this machine's own).
  await writeFile(path.join(root, "mac.json"), JSON.stringify(await macSide(path.join(root, "mac"))), { mode: 0o600 })
  await run("python3", [fileURLToPath(new URL("./fixtures/remote-resume/drive.py", import.meta.url)), process.execPath, fileURLToPath(new URL("../src/entry.js", import.meta.url)),
    JSON.stringify(ssh), container, path.join(root, "mac"), evidence], 900000)
} finally {
  await execute("docker", ["logs", container], { maxBuffer: 16 * 1024 * 1024 }).then((logs) => writeFile(path.join(evidence, "sshd.log"), logs.stdout + logs.stderr), () => undefined)
  await execute("docker", ["exec", container, "sh", "-c", "cat /tmp/model.log; cat /home/node/.local/state/nurelcode/hosts/*.log"], { maxBuffer: 16 * 1024 * 1024 })
    .then((logs) => writeFile(path.join(evidence, "host.log"), logs.stdout + logs.stderr), () => undefined)
  await execute("docker", ["rm", "--force", container]).catch(() => undefined)
  await execute("docker", ["rmi", "--force", image]).catch(() => undefined)
  await Promise.all(["context", "mac", "mac.json", "key", "key.pub", "known_hosts"].map((name) => rm(path.join(root, name), { recursive: true, force: true })))
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const chosen = server.address().port
      server.close(() => resolve(chosen))
    })
  })
}

// A child with the terminal's output, failing on a non-zero exit or after `limit` ms.
function run(command, args, limit) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "inherit", "inherit"], timeout: limit })
    state.child = child
    child.once("error", reject)
    child.once("close", (code, signal) => {
      state.child = undefined
      if (code === 0) return resolve()
      reject(new Error(`${command} ${args[0]} exited ${code ?? signal}`))
    })
  })
}

// sshd answers once the container's setup is done.
async function signsIn(ssh) {
  for (const deadline = Date.now() + 90000; Date.now() < deadline; await setTimeout(500)) {
    if (await execute("ssh", [...ssh, "-o", "ConnectTimeout=3", "-o", "BatchMode=yes", "node@127.0.0.1", "true"], { timeout: 10000 }).then(() => true, () => false)) return
  }
  throw new Error("The container's sshd did not let the run's key in")
}

// This machine's side: a home of its own, whose look settings say the sidebar shows (the container's
// say it hides), and a stand-in for the Mac's clipboard, Preview and browser.
async function macSide(home) {
  const settings = path.join(home, ".local", "state", "nurelcode", "runtime", "opencode")
  await mkdir(settings, { recursive: true })
  await writeFile(path.join(settings, "kv.json"), JSON.stringify({ sidebar: "auto", tool_details_visibility: true }))
  await mkdir(path.join(home, "companion"), { recursive: true })
  return { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:XDG_|SSH_|TMUX$|STY$|NURELCODE_|NUREL_|OPENCODE_)/.test(name))),
    HOME: home, NURELCODE_COMPANION_FAKE: path.join(home, "companion"), TERM: "xterm-256color", LANG: "en_US.UTF-8" }
}
