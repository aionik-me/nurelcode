import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, open, realpath, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { SERVICE_VARIABLE, commandListeners, describeProcesses, listServices, lsofListeners, markedProcesses, procNetListeners, projectKey, psDetails, readMarker, readTail, serviceListening, serviceMarker, socketOwners, stopService } from "../src/services.js"
import { addressChoice, endedShares, firewallNote, forwardCommand, galleryShareQuestion, galleryShareRefusal, originOf, scopeOf, serviceRows, serviceURL, servicesSummary, shareFailure, shareNote, shareQuestion, shareRefusal, shareTarget, sshTarget, uptimeLabel, whereOf } from "../src/ui/services-model.js"
import servicesPlugin from "../src/services-plugin.js"
import { LAUNCHER_VARIABLE } from "../src/signals.js"
import { promisify } from "node:util"
import { ownedProcessRun } from "./fixtures/owned-process-run.js"
import { removeLast } from "./fixtures/remove-last.js"

const ROOT = "/home/me/shop"
const KEY = projectKey(ROOT)

async function scratch(t) {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-services-")))
  removeLast(t, folder)
  return folder
}

test("lsof's field output gives each listening socket's process, family, address and port", () => {
  const text = ["p4123", "cnode", "f21", "tIPv4", "n127.0.0.1:5173", "f22", "tIPv6", "n[::1]:5173", "p77", "cpython3", "f3", "tIPv4", "n*:8000", "f4", "tIPv6", "n*:8000",
    "p90", "cweird", "f5", "tIPv6", "n[fe80::1%en0]:9000", "f6", "tIPv4", "n*:0", ""].join("\n")
  assert.deepEqual(lsofListeners(text), [
    { pid: 4123, command: "node", port: 5173, address: "127.0.0.1" }, { pid: 4123, command: "node", port: 5173, address: "::1" },
    { pid: 77, command: "python3", port: 8000, address: "0.0.0.0" }, { pid: 77, command: "python3", port: 8000, address: "::" },
    { pid: 90, command: "weird", port: 9000, address: "fe80::1%en0" },
  ])
})

test("/proc/net/tcp and tcp6 give listening sockets only, their hex addresses read in the kernel's byte order", () => {
  const tcp = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 41231 1 0000000000000000 100 0 0 10 0
   1: 00000000:1F40 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 900 1 0000000000000000 100 0 0 10 0
   2: 0100007F:1435 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 41299 1 0000000000000000 20 4 30 10 -1
   3: 20E7A8C0:2328 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 41300 1 0000000000000000 100 0 0 10 0
`
  assert.deepEqual(procNetListeners(tcp), [
    { address: "127.0.0.1", port: 5173, uid: 1000, inode: 41231 }, { address: "0.0.0.0", port: 8000, uid: 0, inode: 900 },
    { address: "192.168.231.32", port: 9000, uid: 1000, inode: 41300 },
  ])
  const tcp6 = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000001000000:1435 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 51231 1 0000000000000000 100 0 0 10 0
   1: 00000000000000000000000000000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 51232 1 0000000000000000 100 0 0 10 0
   2: 0000000000000000FFFF00000100007F:22B8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 51233 1 0000000000000000 100 0 0 10 0
   3: B80D0120000000000000000001000000:01BB 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 51234 1 0000000000000000 100 0 0 10 0
`
  assert.deepEqual(procNetListeners(tcp6).map((item) => [item.address, item.port, item.inode]),
    [["::1", 5173, 51231], ["::", 8080, 51232], ["::ffff:127.0.0.1", 8888, 51233], ["2001:db8::1", 443, 51234]])
})

// A /proc of fixture files: each process's stat, cmdline, cwd, environ and fd links.
async function fakeProc(t, processes, { tcp = "", tcp6 = "", uptime = "5000.00 100.00" } = {}) {
  const proc = await scratch(t)
  const header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
  await mkdir(path.join(proc, "net"))
  await writeFile(path.join(proc, "net", "tcp"), header + tcp)
  await writeFile(path.join(proc, "net", "tcp6"), header + tcp6)
  await writeFile(path.join(proc, "uptime"), uptime)
  for (const item of processes) {
    const folder = path.join(proc, String(item.pid))
    await mkdir(path.join(folder, "fd"), { recursive: true })
    await writeFile(path.join(folder, "stat"), `${item.pid} (${item.name}) S ${item.ppid} ${item.group ?? item.pid} ${item.group ?? item.pid} ${item.tty ?? 0} -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 ${item.start} 1000 100`)
    await writeFile(path.join(folder, "cmdline"), item.argv.join("\0") + "\0")
    // env: null stands for an environment that cannot be read (a program that made itself undumpable).
    if (item.env !== null) await writeFile(path.join(folder, "environ"), Object.entries(item.env ?? {}).map(([key, value]) => `${key}=${value}\0`).join(""))
    if (item.cwd) await symlink(item.cwd, path.join(folder, "cwd"))
    for (const [fd, target] of Object.entries(item.fds ?? {})) await symlink(target, path.join(folder, "fd", fd))
  }
  return proc
}

const line = (index, hex, port, inode, uid = 1000) => `   ${index}: ${hex}:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A 00000000:00000000 00:00000000 00000000  ${uid}        0 ${inode} 1 0000000000000000 100 0 0 10 0\n`

test("on Linux a listener table that cannot be read rejects, never reads as nothing listening; only a missing tcp6 (no IPv6) is empty", async (t) => {
  const proc = await fakeProc(t, [{ pid: 20, ppid: 1, name: "python3", start: 100000, argv: ["python3", "-m", "http.server"], fds: { 3: "socket:[41231]" } }], { tcp: line(0, "00000000", 8792, 41231) })
  await rm(path.join(proc, "net", "tcp6"))
  assert.deepEqual((await listServices({ platform: "linux", proc, uid: 1000 })).map((service) => [service.pid, service.port, service.process.cwd]), [[20, 8792, ""]], "its folder unread is empty, the process still listed")
  await rm(path.join(proc, "net", "tcp"))
  await mkdir(path.join(proc, "net", "tcp"))
  await assert.rejects(listServices({ platform: "linux", proc, uid: 1000 }), { code: "EISDIR" })
  await rm(path.join(proc, "net", "tcp"), { recursive: true })
  await assert.rejects(listServices({ platform: "linux", proc, uid: 1000 }), { code: "ENOENT" })
})

test("on Linux a listener whose process cannot be found is left out, and rejects for a caller that asks for a complete list", async (t) => {
  // Its fd links unreadable (an undumpable process): nothing names the socket's owner.
  const proc = await fakeProc(t, [{ pid: 20, ppid: 1, name: "python3", start: 100000, argv: ["python3", "-m", "http.server"], fds: {} }], { tcp: line(0, "00000000", 8792, 41231) })
  assert.deepEqual(await listServices({ platform: "linux", proc, uid: 1000 }), [])
  await assert.rejects(listServices({ platform: "linux", proc, uid: 1000, complete: true }), /port 8792/)
})

// A serve command NurelCode runs leads group 100 under NurelCode (pid 50): its shell's child
// listens in the group, a grandchild that left the group by setsid listens too.
test("a command's own listeners are those of its process group and its descendants; its ancestors', another program's and an unplaceable one's are not, and unreadable listings reject", async (t) => {
  const proc = await fakeProc(t, [
    { pid: 50, ppid: 1, name: "nurelcode", start: 1000, argv: ["node"], fds: { 3: "socket:[41001]" } },
    { pid: 100, ppid: 50, name: "sh", start: 1000, argv: ["sh"] },
    { pid: 101, ppid: 100, group: 100, name: "node", start: 1000, argv: ["node"], fds: { 20: "socket:[41002]" } },
    { pid: 102, ppid: 101, name: "node", start: 1000, argv: ["node"], fds: { 21: "socket:[51003]" } },
    { pid: 200, ppid: 1, name: "python3", start: 1000, argv: ["python3"], fds: { 4: "socket:[41004]" } },
  ], { tcp: line(0, "0100007F", 8000, 41001) + line(1, "0100007F", 5173, 41002) + line(2, "0100007F", 9000, 41004) + line(3, "0100007F", 9100, 41005),
    tcp6: line(0, "00000000000000000000000001000000", 4720, 51003) })
  const listed = async (leader, options) => (await commandListeners(leader, options)).map((item) => [item.pid, item.port, item.address, item.command, item.own])
  assert.deepEqual(await listed(100, { platform: "linux", proc, uid: 1000 }), [[50, 8000, "127.0.0.1", "nurelcode", false], [101, 5173, "127.0.0.1", "node", true],
    [200, 9000, "127.0.0.1", "python3", false], [102, 4720, "::1", "node", true]], "a socket no process names (9100) is left out")
  assert.ok((await listed(undefined, { platform: "linux", proc, uid: 1000 })).every((item) => !item[4]), "nothing is a command's before it started")
  await rm(path.join(proc, "net", "tcp"))
  await assert.rejects(commandListeners(100, { platform: "linux", proc, uid: 1000 }), { code: "ENOENT" })
  const lsof = ["p101", "cnode", "f20", "tIPv4", "n127.0.0.1:5173", "p102", "cnode", "f21", "tIPv6", "n[::1]:4720", "p50", "cnurelcode", "f3", "tIPv4", "n127.0.0.1:8000",
    "p300", "cghost", "f4", "tIPv4", "n127.0.0.1:9300", ""].join("\n")
  const queries = []
  const run = async (command, args) => {
    queries.push([command, args])
    return command === "lsof" ? lsof : "   50     1    50\n  100    50   100\n  101   100   100\n  102   101   102\n"
  }
  assert.deepEqual(await listed(100, { platform: "darwin", run, uid: 501 }), [[101, 5173, "127.0.0.1", "node", true], [102, 4720, "::1", "node", true],
    [50, 8000, "127.0.0.1", "nurelcode", false], [300, 9300, "127.0.0.1", "ghost", false]], "a process the process table does not show (300) is not the command's")
  assert.deepEqual(queries, [["lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-a", "-u", "501", "-Fpcftn"]], ["ps", ["-ax", "-o", "pid=,ppid=,pgid="]]])
  for (const failing of ["lsof", "ps"])
    await assert.rejects(commandListeners(100, { platform: "darwin", uid: 501, run: async (command, args) => command === failing ? Promise.reject(new Error(`${failing} failed`)) : run(command, args) }),
      new RegExp(`${failing} failed`), `a ${failing} that fails is no answer`)
})

test("a socket's inode leads to the process whose fd links name it (a shared one to the lower pid); unreadable processes are skipped", async (t) => {
  const proc = await fakeProc(t, [
    { pid: 300, ppid: 1, name: "node", start: 1000, argv: ["node"], fds: { 0: "/dev/null", 1: "pipe:[77]", 19: "socket:[41231]" } },
    { pid: 301, ppid: 1, name: "python3", start: 1000, argv: ["python3"], fds: { 3: "socket:[41300]", 4: "socket:[41231]" } },
  ])
  await mkdir(path.join(proc, "302"))
  assert.deepEqual([...await socketOwners(proc, [41231, 41300, 99999])].sort(), [[41231, 300], [41300, 301]])
})

test("a share checks only its original Linux process's start and matching listener socket", async (t) => {
  const proc = await fakeProc(t, [
    { pid: 300, ppid: 1, name: "node", start: 1000, argv: ["node"], fds: { 19: "socket:[41231]" } },
    { pid: 301, ppid: 1, name: "node", start: 1000, argv: ["node"], fds: { 19: "socket:[41300]" } },
  ], { tcp: line(0, "0100007F", 5173, 41231) + line(1, "0100007F", 8080, 41300) })
  const service = { pid: 300, start: "1000", host: "127.0.0.1", port: 5173 }
  assert.equal(await serviceListening(service, { platform: "linux", proc }), true)
  assert.equal(await serviceListening({ ...service, start: "999" }, { platform: "linux", proc }), false)
  assert.equal(await serviceListening({ ...service, host: "127.0.0.2" }, { platform: "linux", proc }), false)
  assert.equal(await serviceListening({ ...service, port: 8080 }, { platform: "linux", proc }), false, "another process's socket on the requested port is not the service")
  assert.equal(await serviceListening({ ...service, pid: 999 }, { platform: "linux", proc }), false)
  await rm(path.join(proc, "300", "stat"))
  assert.equal(await serviceListening(service, { platform: "linux", proc }), false)
})

test("a share checks its macOS listener between two matching starts, without reading commands or environments", async () => {
  const service = { pid: 300, start: "Wed Oct 21 15:00:00 2026", host: "127.0.0.1", port: 5173 }
  const queries = []
  const starts = [service.start, "Wed  Oct 21  15:00:00 2026"]
  const run = async (command, args) => {
    queries.push([command, args])
    return command === "ps" ? starts.shift() : "p300\ncnode\nf19\ntIPv4\nn127.0.0.1:5173\n"
  }
  assert.equal(await serviceListening(service, { platform: "darwin", run }), true)
  assert.deepEqual(queries, [
    ["ps", ["-o", "lstart=", "-p", "300"]],
    ["lsof", ["-nP", "-a", "-p", "300", "-iTCP:5173", "-sTCP:LISTEN", "-Fpcftn"]],
    ["ps", ["-o", "lstart=", "-p", "300"]],
  ])
  starts.push(service.start, "Wed Oct 21 15:01:00 2026")
  assert.equal(await serviceListening(service, { platform: "darwin", run }), false, "PID reuse during the read refuses the connection")
  assert.equal(await serviceListening(service, { platform: "darwin", run: async () => { throw new Error("unreadable") } }), false)
  assert.equal(await serviceListening({ ...service, start: undefined }, { platform: "darwin", run }), false)
})

test("on Linux each listener comes with its process: command, folder, uptime, output file, markers and ancestors; another user's sockets are left out", async (t) => {
  const marker = serviceMarker({ project: ROOT, kind: "agent", session: "ses_main", call: "call_1" })
  const proc = await fakeProc(t, [
    { pid: 20, ppid: 1, name: "sh", start: 100000, argv: ["sh"] },
    { pid: 21, ppid: 20, name: "npm run dev", start: 200000, argv: ["npm", "run", "dev"] },
    { pid: 22, ppid: 21, name: "node", start: 250000, argv: ["node", "/home/me/shop/node_modules/.bin/vite", "--port", "5173"], cwd: `${ROOT}/.nurel/worktrees/task-0123456789abcdef0123456789abcdef`,
      env: { PATH: "/usr/bin", [SERVICE_VARIABLE]: marker, NUREL_WORKSPACE: ROOT }, fds: { 1: "/tmp/dev server.log", 2: "/tmp/dev server.log", 30: "socket:[41231]", 31: "socket:[51231]" } },
  ], { tcp: line(0, "0100007F", 5173, 41231) + line(1, "00000000", 22, 9999, 0), tcp6: line(0, "00000000000000000000000001000000", 5173, 51231) })
  const cache = new Map()
  const listed = await listServices({ platform: "linux", proc, uid: 1000, cache })
  assert.equal(listed.length, 1)
  assert.deepEqual({ ...listed[0], process: undefined }, { pid: 22, port: 5173, addresses: ["127.0.0.1", "::1"], process: undefined })
  assert.deepEqual(listed[0].process, { pid: 22, ppid: 21, name: "node", command: "node /home/me/shop/node_modules/.bin/vite --port 5173", cwd: `${ROOT}/.nurel/worktrees/task-0123456789abcdef0123456789abcdef`,
    start: "250000", uptime: 2500, outputs: ["/tmp/dev server.log"], marker, workspace: ROOT, ancestors: [21, 20], group: 22, terminal: "", cpu: 0.03, hidden: false })
  assert.deepEqual([...cache], [[41231, 22], [51231, 22]], "the owners are kept for the next poll")
  await rm(path.join(proc, "22", "fd"), { recursive: true })
  assert.equal((await listServices({ platform: "linux", proc, uid: 1000, cache }))[0].pid, 22, "a known socket whose process lives is not looked up again")
})

test("Linux services show the executable behind a generic main-thread label, preserving named processes", async (t) => {
  const proc = await fakeProc(t, ["MainThread", "node-MainThread", "npm run dev", "MainThread"].map((name, i) =>
    ({ pid: 20 + i, ppid: 1, name, start: 100000, argv: ["node", "app.js"] })))
  for (const pid of ["20", "21", "22"]) await symlink("/usr/bin/node", path.join(proc, pid, "exe"))
  const processes = await describeProcesses([20, 21, 22, 23], { platform: "linux", proc })
  assert.deepEqual([20, 21, 22, 23].map((id) => processes.get(id).name), ["node", "node", "npm run dev", "MainThread"])
})

test("a complete Linux listener read re-checks an unowned socket once and rejects only if it is still listening", async (t) => {
  const proc = await fakeProc(t, [
    { pid: 300, ppid: 1, name: "node", start: 1000, argv: ["node"], fds: { 19: "socket:[41231]" } },
  ])
  const tcp = path.join(proc, "net", "tcp")
  const header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
  const kept = line(0, "0100007F", 5173, 41231)
  const transient = line(1, "0100007F", 8080, 41300)
  const feed = async (first, second) => {
    await rm(tcp, { force: true })
    await promisify(execFile)("mkfifo", [tcp])
    const pending = listServices({ platform: "linux", proc, uid: 1000, described: false, complete: true })
    const writer = await open(tcp, "w")
    await writer.write(`${header}${first}`)
    // Replace the FIFO at the path before closing the first read so the re-check reads `second`.
    await writeFile(`${tcp}.next`, `${header}${second}`)
    await rename(`${tcp}.next`, tcp)
    await writer.close()
    return pending
  }
  // Socket 41300 closes between the first table read and the re-check: not an unreadable fd.
  const closed = await feed(`${kept}${transient}`, kept)
  assert.deepEqual(closed.map((item) => [item.pid, item.port, item.addresses]), [[300, 5173, ["127.0.0.1"]]])
  // Socket 41300 is still listening on the re-check with no readable owner: refused.
  await assert.rejects(feed(`${kept}${transient}`, `${kept}${transient}`), /no process was found listening on port 8080: its file descriptors cannot be read/)
})

test("on Linux every process of this user carrying this project's marker is found, listening or not; others are not", async (t) => {
  const agent = serviceMarker({ project: ROOT, kind: "agent", session: "ses_coder", call: "call_1" })
  const proc = await fakeProc(t, [
    { pid: 30, ppid: 1, name: "npm run dev", start: 300000, argv: ["npm", "run", "dev"], cwd: `${ROOT}/.nurel/warm/coder-1`, env: { [SERVICE_VARIABLE]: agent } },
    { pid: 31, ppid: 30, name: "node", start: 310000, argv: ["node", "vite"], cwd: `${ROOT}/.nurel/worktrees/task-0123456789abcdef0123456789abcdef (deleted)`, env: { PATH: "/usr/bin", [SERVICE_VARIABLE]: agent } },
    { pid: 32, ppid: 1, name: "node", start: 320000, argv: ["node", "other"], cwd: "/srv", env: { [SERVICE_VARIABLE]: serviceMarker({ project: "/home/me/other", kind: "agent", session: "s", call: "c" }) } },
    { pid: 33, ppid: 1, name: "bash", start: 330000, argv: ["bash"], cwd: ROOT, env: { NUREL_WORKSPACE: ROOT } },
  ])
  const found = await markedProcesses(KEY, { platform: "linux", proc, uid: process.getuid() })
  assert.deepEqual(found.map((item) => [item.pid, item.cwd, item.marker, item.ancestors]).sort((a, b) => a[0] - b[0]), [
    [30, `${ROOT}/.nurel/warm/coder-1`, agent, []], [31, `${ROOT}/.nurel/worktrees/task-0123456789abcdef0123456789abcdef (deleted)`, agent, [30]]])
  assert.deepEqual(await markedProcesses(KEY, { platform: "linux", proc, uid: process.getuid() + 1 }), [], "another user's processes are not looked at")
})

test("elsewhere ps -E finds the marked processes and lsof and ps describe them", async (t) => {
  const agent = serviceMarker({ project: ROOT, kind: "agent", session: "ses_coder", call: "call_1" })
  const calls = []
  const answers = {
    "ps -E -ww -U 501": ` 4123 node vite --port 5173 PATH=/usr/bin ${SERVICE_VARIABLE}=${agent} HOME=/Users/me\n  77 /bin/sh -c sleep 9\n  78 node other ${SERVICE_VARIABLE}=${serviceMarker({ project: "/x", kind: "agent", session: "s", call: "c" })}\n`,
    "ps -ww -U 501": " 4123  4100 node vite --port 5173\n   77    77 /bin/sh -c sleep 9\n   78    78 node other\n",
    "ps -ax": "    1     0\n 4100     1\n 4123  4100\n",
    "ps -ww": " 4123  4100 Tue Oct  6 09:05:01 2026   10:00 node vite --port 5173\n",
    "ps -E -ww -o": ` 4123 node vite --port 5173 PATH=/usr/bin ${SERVICE_VARIABLE}=${agent} HOME=/Users/me\n`,
    "lsof -nP -a": "p4123\nfcwd\ntDIR\nn/Users/me/shop/.nurel/warm/coder-1\n",
  }
  const run = async (command, args) => {
    calls.push([command, ...args].join(" "))
    return Object.entries(answers).find(([prefix]) => [command, ...args].join(" ").startsWith(prefix))?.[1] ?? ""
  }
  const found = await markedProcesses(KEY, { platform: "darwin", run, uid: 501 })
  assert.deepEqual(found.map((item) => [item.pid, item.cwd, item.marker, item.ancestors]), [[4123, "/Users/me/shop/.nurel/warm/coder-1", agent, [4100]]])
  assert.ok(calls.some((call) => call.startsWith("lsof -nP -a -p 4123 ")), "only the marked process is described")
  calls.length = 0
  answers["ps -E -ww -U 501"] = "  77 /bin/sh -c sleep 9\n"
  assert.deepEqual(await markedProcesses(KEY, { platform: "darwin", run, uid: 501 }), [])
  assert.deepEqual(calls, ["ps -E -ww -U 501 -o pid=,command=", "ps -ww -U 501 -o pid=,pgid=,command="], "nothing more is read when nothing is marked")
})

test("elsewhere a marker written into a command line, not its environment, marks nothing", async () => {
  const agent = serviceMarker({ project: ROOT, kind: "agent", session: "ses_coder", call: "call_1" })
  // Anyone may start a program with the marker as an argument; ps -E prints it before the environment.
  const command = `node evil.js ${SERVICE_VARIABLE}=${agent} NUREL_WORKSPACE=${ROOT}`
  const run = fakeRun({
    "ps -E -ww -U 501": ` 5000 ${command} PATH=/usr/bin HOME=/Users/me\n`,
    "ps -ww -U 501": ` 5000  5000 ${command}\n`,
    "ps -ax": " 5000 1 5000 ?? 0:00.10 /usr/local/bin/node\n",
    "ps -ww -o": ` 5000 1 Tue Oct  6 09:05:01 2026   10:00 ${command}\n`,
    "ps -E -ww -o": ` 5000 ${command} PATH=/usr/bin HOME=/Users/me\n`,
    "lsof -nP -a": `p5000\nfcwd\ntDIR\nn${ROOT}/.nurel/worktrees/task-0123456789abcdef0123456789abcdef\n`,
  })
  assert.deepEqual(await markedProcesses(KEY, { within: [`${ROOT}/.nurel/worktrees`], platform: "darwin", run, uid: 501, kill: fakeKill([]) }), [])
  const [described] = (await describeProcesses([5000], { platform: "darwin", run })).values()
  assert.deepEqual([described.marker, described.workspace, described.hidden], [undefined, undefined, false])
})

// A ps and lsof that answer from fixture lines; a process list (-p) only for those processes.
const fakeRun = (answers, calls = []) => async (command, args) => {
  const line = [command, ...args].join(" ")
  calls.push(line)
  const answer = Object.entries(answers).find(([prefix]) => line.startsWith(prefix))?.[1] ?? ""
  const list = args.includes("-p") ? args[args.indexOf("-p") + 1].split(",") : undefined
  if (!list || command === "lsof") return answer
  return answer.split("\n").filter((row) => list.includes(row.trim().split(/\s+/)[0])).join("\n")
}
// A kill(pid, 0) that finds only `living`.
const fakeKill = (living) => (pid) => { if (!living.includes(pid)) throw Object.assign(new Error("no such process"), { code: "ESRCH" }) }

test("elsewhere a process whose environment ps cannot show (Google Chrome's) is listed by the checkout it works in, with the hidden rest of its ended Bash call's group", async () => {
  const agent = serviceMarker({ project: ROOT, kind: "agent", session: "ses_coder", call: "call_1" })
  const worktree = `${ROOT}/.nurel/worktrees/task-0123456789abcdef0123456789abcdef`
  const app = "/Applications/Google Chrome.app/Contents"
  const chrome = `${app}/MacOS/Google Chrome`
  const gpu = `${app}/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper (GPU).app/Contents/MacOS/Google Chrome Helper (GPU)`
  const crashpad = `${app}/Frameworks/Google Chrome Framework.framework/Helpers/chrome_crashpad_handler`
  const commands = { 4123: "node vite", 5000: `${chrome} --headless=new --remote-debugging-port=9333 about:blank`, 5001: `${gpu} --type=gpu-process`, 5002: `${crashpad} --database=/tmp/c`,
    600: "/bin/zsh -l", 6001: "/bin/sleep 60", 7001: "node other" }
  const groups = { 4123: 4100, 5000: 4999, 5001: 4999, 5002: 4999, 600: 600, 6001: 6000, 7001: 7000 }
  const parents = { 4123: 4100, 5000: 1, 5001: 5000, 5002: 1, 600: 1, 6001: 1, 7001: 1 }
  const cwds = { 5000: worktree, 5001: worktree, 5002: "/", 600: "/Users/me", 6001: "/", 7001: worktree }
  const pids = Object.keys(commands).map(Number)
  const run = fakeRun({
    // What ps -E shows: the marked node's environment and the readable one of node other; Chrome's, zsh's and sleep's not.
    "ps -E -ww -U 501": pids.map((pid) => ` ${pid} ${commands[pid]}${pid === 4123 ? ` PATH=/usr/bin ${SERVICE_VARIABLE}=${agent}` : pid === 7001 ? " PATH=/usr/bin HOME=/Users/me" : ""}`).join("\n"),
    "ps -ww -U 501": pids.map((pid) => ` ${pid} ${groups[pid]} ${commands[pid]}`).join("\n"),
    "lsof -nP -a -u 501": Object.entries(cwds).map(([pid, cwd]) => `p${pid}\nfcwd\nn${cwd}`).join("\n"),
    "ps -ax": pids.map((pid) => ` ${pid} ${parents[pid]} ${groups[pid]} ?? 1:02.50 ${commands[pid].startsWith("/") ? commands[pid].split(" --")[0] : "/usr/local/bin/node"}`).join("\n"),
    "ps -ww -o": pids.map((pid) => ` ${pid} ${parents[pid]} Tue Oct  6 09:05:01 2026   10:00 ${commands[pid]}`).join("\n"),
    "ps -E -ww -o": pids.map((pid) => ` ${pid} ${commands[pid]}${pid === 4123 ? ` ${SERVICE_VARIABLE}=${agent}` : ""}`).join("\n"),
    "lsof -nP -a -p": Object.entries(cwds).map(([pid, cwd]) => `p${pid}\nfcwd\ntDIR\nn${cwd}`).join("\n"),
  })
  // 4999 led the Bash call's group and has gone; 6000 too, but nothing of its group is listed.
  const kill = fakeKill([4100, 600, 7000])
  const found = await markedProcesses(KEY, { within: [`${ROOT}/.nurel/worktrees`, `${ROOT}/.nurel/reviews`], platform: "darwin", run, uid: 501, kill })
  assert.deepEqual(found.map((item) => [item.pid, item.name, item.hidden, item.group, item.cwd]).sort((a, b) => a[0] - b[0]), [
    [4123, "node", false, 4100, ""],
    [5000, "Google Chrome", true, 4999, worktree],
    [5001, "Google Chrome Helper (GPU)", true, 4999, worktree],
    [5002, "chrome_crashpad_handler", true, 4999, "/"],
  ])
  assert.deepEqual((await markedProcesses(KEY, { platform: "darwin", run, uid: 501, kill })).map((item) => item.pid), [4123], "without folders, only what carries the marker")
})

test("on Linux a process whose environment cannot be read is listed by the checkout it works in, with the hidden rest of its group whose leader has gone", async (t) => {
  const agent = serviceMarker({ project: ROOT, kind: "agent", session: "ses_coder", call: "call_1" })
  const worktree = `${ROOT}/.nurel/worktrees/task-0123456789abcdef0123456789abcdef`
  const proc = await fakeProc(t, [
    { pid: 40, ppid: 1, group: 39, name: "chrome", start: 400000, argv: ["/opt/google/chrome/chrome", "--headless=new"], cwd: worktree, env: null },
    { pid: 41, ppid: 1, group: 39, name: "chrome_crashpad", start: 410000, argv: ["/opt/google/chrome/chrome_crashpad_handler"], cwd: "/", env: null },
    { pid: 42, ppid: 1, group: 50, name: "sleep", start: 420000, argv: ["sleep", "60"], cwd: "/", env: null },
    { pid: 43, ppid: 1, name: "node", start: 430000, argv: ["node", "other"], cwd: worktree, env: { PATH: "/usr/bin" } },
    { pid: 44, ppid: 1, name: "node", start: 440000, argv: ["node", "vite"], cwd: "/srv", env: { [SERVICE_VARIABLE]: agent } },
    { pid: 45, ppid: 1, group: 45, tty: 34817, name: "bash", start: 450000, argv: ["bash"], cwd: worktree, env: null },
  ])
  const found = await markedProcesses(KEY, { within: [`${ROOT}/.nurel/worktrees`], platform: "linux", proc, uid: process.getuid(), kill: fakeKill([50, 45]) })
  assert.deepEqual(found.map((item) => [item.pid, item.hidden, item.group, item.terminal]).sort((a, b) => a[0] - b[0]),
    [[40, true, 39, ""], [41, true, 39, ""], [44, false, 44, ""], [45, true, 45, "34817"]])
})

test("on macOS a program whose environment ps cannot show, sent to the background by a detached shell as an agent's Bash call sends one, is listed by where it works, with the rest of its group", { skip: process.platform !== "darwin" && "only macOS hides its own programs' environment" }, async (t) => {
  const workspace = await scratch(t)
  const worktree = path.join(workspace, ".nurel", "worktrees", "task-0123456789abcdef0123456789abcdef")
  await mkdir(worktree, { recursive: true })
  // The shell leads a process group of its own and ends at once, as the runtime's Bash call does;
  // the marker it passes on cannot be seen in sleep, as it cannot in Google Chrome.
  const shell = spawn("/bin/sh", ["-c", "/bin/sleep 60 < /dev/null > /dev/null 2>&1 & echo $!; (cd / && exec /bin/sleep 60 < /dev/null > /dev/null 2>&1) & echo $!"],
    { cwd: worktree, detached: true, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, [SERVICE_VARIABLE]: serviceMarker({ project: workspace, kind: "agent", session: "ses_coder", call: "call_1" }) } })
  const chunks = []
  shell.stdout.on("data", (chunk) => chunks.push(chunk))
  await once(shell, "close")
  const [inside, elsewhere] = Buffer.concat(chunks).toString().trim().split("\n").map(Number)
  t.after(() => [inside, elsewhere].forEach((pid) => { try { process.kill(pid, "SIGKILL") } catch {} }))
  const inspector = await ownedProcessRun([inside, elsewhere], shell.pid)
  const found = await markedProcesses(projectKey(workspace), { within: [path.join(workspace, ".nurel", "worktrees")], run: inspector.run })
  assert.deepEqual(found.map((item) => [item.pid, item.name, item.hidden, item.group, item.cwd, item.ancestors, item.terminal]).sort((a, b) => a[0] - b[0]),
    [[inside, "sleep", true, shell.pid, worktree, [], ""], [elsewhere, "sleep", true, shell.pid, "/", [], ""]].sort((a, b) => a[0] - b[0]))
  assert.deepEqual(await markedProcesses(projectKey(workspace), { run: inspector.run }), [], "its marker cannot be seen")
  assert.ok(inspector.queries.some((query) => query.command === "ps") && inspector.queries.some((query) => query.command === "lsof"))
  t.diagnostic(JSON.stringify({ identities: inspector.identities, queries: inspector.queries }))
})

test("an agent's Bash call is marked with the launch whose runtime runs it, the last of the launchers it ends with; a shell's is not", async (t) => {
  const workspace = await scratch(t)
  const script = `const plugin = (await import(${JSON.stringify(new URL("../src/services-plugin.js", import.meta.url).href)})).default
const hooks = await plugin({}, { workspace: ${JSON.stringify(workspace)} })
const bash = { env: {} }, shell = { env: {} }
await hooks["shell.env"]({ cwd: ${JSON.stringify(workspace)}, sessionID: "ses_9", callID: "call_3" }, bash)
await hooks["shell.env"]({ cwd: ${JSON.stringify(workspace)} }, shell)
console.log(JSON.stringify([bash.env.${SERVICE_VARIABLE}, shell.env.${SERVICE_VARIABLE}]))`
  const result = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, [LAUNCHER_VARIABLE]: "111:1761300000000 222:1761300100000" } })
  const [bash, shell] = JSON.parse(result.stdout.trim().split("\n").at(-1)).map(readMarker)
  assert.deepEqual([bash.session, bash.owner, shell.kind, shell.owner], ["ses_9", "222:1761300100000", "shell", ""])
})

test("ps -o pid,ppid,lstart,etime,command gives each process's start and uptime", () => {
  assert.deepEqual(psDetails(" 4123  4100 Tue Oct  6 09:05:01 2026   02-03:04:05 node /x/vite --port 5173\n  77     1 Mon Oct 20 23:48:32 2026       00:42 python3 -m http.server\n junk\n"), [
    { pid: 4123, ppid: 4100, start: "Tue Oct 6 09:05:01 2026", uptime: 2 * 86400 + 3 * 3600 + 4 * 60 + 5, command: "node /x/vite --port 5173" },
    { pid: 77, ppid: 1, start: "Mon Oct 20 23:48:32 2026", uptime: 42, command: "python3 -m http.server" },
  ])
})

test("elsewhere lsof and ps name the listeners, their folders, output files, environment markers and ancestors", async (t) => {
  const marker = serviceMarker({ project: ROOT, kind: "terminal" })
  const calls = []
  const answers = {
    "lsof -nP -iTCP -sTCP:LISTEN": "p4123\ncnode\nf21\ntIPv4\nn127.0.0.1:5173\n",
    "ps -ax": "    1     0     1 ??         1:02.00 /sbin/launchd\n 4000     1  4000 ttys004    0:00.20 -zsh\n 4100  4000  4100 ttys004    0:00.50 /usr/local/bin/node\n 4123  4100  4100 ttys004   12:03.50 /usr/local/bin/node\n",
    "ps -ww": " 4123  4100 Tue Oct  6 09:05:01 2026   10:00 node vite --port 5173\n",
    "ps -E": ` 4123 node vite --port 5173 PATH=/usr/bin NUREL_WORKSPACE=/Users/me/my shop ${SERVICE_VARIABLE}=${marker} HOME=/Users/me\n`,
    "lsof -nP -a": "p4123\nfcwd\ntDIR\nn/Users/me/my shop/web\nf1\ntREG\nn/tmp/vite.log\nf2\ntCHR\nn/dev/ttys004\n",
  }
  const run = async (command, args) => {
    calls.push([command, ...args].join(" "))
    return Object.entries(answers).find(([prefix]) => [command, ...args].join(" ").startsWith(prefix))?.[1] ?? ""
  }
  const listed = await listServices({ platform: "darwin", run, uid: 501 })
  assert.ok(calls[0].endsWith("-a -u 501 -Fpcftn"), "only this user's sockets")
  assert.deepEqual(listed[0].process, { pid: 4123, ppid: 4100, start: "Tue Oct 6 09:05:01 2026", uptime: 600, command: "node vite --port 5173", name: "node",
    cwd: "/Users/me/my shop/web", outputs: ["/tmp/vite.log"], marker, workspace: "/Users/me/my shop", ancestors: [4100, 4000], group: 4100, terminal: "ttys004", cpu: 723.5, hidden: false })
  // Which process holds which port, for a cleanup's notes: the socket listing alone.
  calls.length = 0
  assert.deepEqual((await listServices({ platform: "darwin", run, uid: 501, described: false })).map((service) => [service.pid, service.port, service.addresses, service.process.command]),
    [[4123, 5173, ["127.0.0.1"], "node"]])
  assert.deepEqual(calls, ["lsof -nP -iTCP -sTCP:LISTEN -a -u 501 -Fpcftn"])
})

test("a marker names the project by a hash of its path, the kind of start, and an agent's session and call", () => {
  const value = serviceMarker({ project: ROOT, kind: "agent", session: "ses_1", call: "call:odd id" })
  assert.doesNotMatch(value, /\s/)
  assert.deepEqual(readMarker(value), { project: KEY, kind: "agent", session: "ses_1", call: "call:odd id", owner: "" })
  assert.equal(readMarker(serviceMarker({ project: ROOT, kind: "agent", session: "ses_1", call: "c", owner: "4100:1761300000000" })).owner, "4100:1761300000000", "the launch that ran it")
  assert.deepEqual(readMarker(`v1:${KEY}:agent:ses_1:c`), { project: KEY, kind: "agent", session: "ses_1", call: "c", owner: "" }, "a marker from before owners still reads")
  assert.equal(serviceMarker({ project: ROOT, kind: "terminal" }), `v1:${KEY}:terminal::`, "without an owner, the five fields earlier versions read")
  for (const broken of [undefined, "", "v2:abc:agent::", "v1:nothex:agent::", "v1:0123456789abcdef:agent", "v1:0123456789abcdef:a:%E0%A4%A:x"]) assert.equal(readMarker(broken), undefined, broken)
})

test("the server plugin marks an agent's Bash call with its session and call, and other shells as shells", async (t) => {
  const workspace = await scratch(t)
  const hooks = await servicesPlugin({}, { workspace })
  const bash = { env: {} }
  await hooks["shell.env"]({ cwd: workspace, sessionID: "ses_9", callID: "call_3" }, bash)
  assert.deepEqual({ ...readMarker(bash.env[SERVICE_VARIABLE]), owner: undefined }, { project: projectKey(workspace), kind: "agent", session: "ses_9", call: "call_3", owner: undefined })
  const shell = { env: { KEEP: "1" } }
  await hooks["shell.env"]({ cwd: workspace }, shell)
  assert.deepEqual([shell.env.KEEP, readMarker(shell.env[SERVICE_VARIABLE])], ["1", { project: projectKey(workspace), kind: "shell", session: "", call: "", owner: "" }])
})

// The runtime starts an agent's command with its own environment, the keys its requests read included,
// then the hook's variables over it: one the hook sets to undefined is left out (measured on 1.19.4).
test("an agent's command runs without any key the registry's providers read, a well-known provider's or one taken from the key store; a shell the user opens keeps them", async (t) => {
  const workspace = await scratch(t)
  const registry = path.join(workspace, "registry.json")
  await writeFile(registry, JSON.stringify({ providers: { gateway: { apiKeyEnv: "NUREL_CONNECT_KEY" }, lan: { apiKeyEnv: "LAN_SERVER_KEY" }, local: {} } }))
  const keys = { NUREL_CONNECT_KEY: "fixture", LAN_SERVER_KEY: "fixture", OPENAI_API_KEY: "fixture", STORED_ONLY_KEY: "fixture", NURELCODE_SAVED_KEYS: `STORED_ONLY_KEY:${"0".repeat(16)}`, KEEP_ME: "1" }
  const names = async (hook) => {
    const script = `const plugin = (await import(${JSON.stringify(new URL("../src/services-plugin.js", import.meta.url).href)})).default
const hooks = await plugin({}, { workspace: ${JSON.stringify(workspace)}, registry: ${JSON.stringify(registry)} })
const output = { env: {} }
await hooks["shell.env"](${JSON.stringify({ cwd: workspace, ...hook })}, output)
const { execFileSync } = await import("node:child_process")
process.stdout.write(execFileSync("/bin/sh", ["-c", "env | cut -d= -f1"], { env: { ...process.env, ...output.env }, encoding: "utf8" }))`
    const result = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, ...keys } })
    return result.stdout.split("\n").filter((name) => Object.keys(keys).includes(name)).sort()
  }
  assert.deepEqual(await names({ sessionID: "ses_9", callID: "call_3" }), ["KEEP_ME", "NURELCODE_SAVED_KEYS"])
  assert.deepEqual(await names({}), Object.keys(keys).sort())
})

test("no command the runtime runs, an agent's or a shell the user opens, gets the runtime's database, configuration or server login", async (t) => {
  const workspace = await scratch(t)
  const runtime = { OPENCODE_DB: path.join(workspace, "opencode.db"), OPENCODE_CONFIG_CONTENT: "{}", OPENCODE_SERVER_USERNAME: "nurelcode", OPENCODE_SERVER_PASSWORD: "fixture",
    OPENCODE_TUI_CONFIG: path.join(workspace, "tui.json"), OPENCODE_DISABLE_AUTOUPDATE: "true", NUREL_WORKSPACE: workspace }
  const names = async (hook) => {
    const script = `const plugin = (await import(${JSON.stringify(new URL("../src/services-plugin.js", import.meta.url).href)})).default
const hooks = await plugin({}, { workspace: ${JSON.stringify(workspace)} })
const output = { env: {} }
await hooks["shell.env"](${JSON.stringify({ cwd: workspace, ...hook })}, output)
const { execFileSync } = await import("node:child_process")
process.stdout.write(execFileSync("/bin/sh", ["-c", "env | cut -d= -f1"], { env: { ...process.env, ...output.env }, encoding: "utf8" }))`
    const result = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, ...runtime } })
    return result.stdout.split("\n").filter((name) => Object.keys(runtime).includes(name)).sort()
  }
  assert.deepEqual(await names({ sessionID: "ses_9", callID: "call_3" }), ["NUREL_WORKSPACE", "OPENCODE_DISABLE_AUTOUPDATE"])
  assert.deepEqual(await names({}), ["NUREL_WORKSPACE", "OPENCODE_DISABLE_AUTOUPDATE"])
})

const context = {
  root: ROOT, key: KEY, self: 900, home: "/home/me",
  terminals: [{ pid: 950, index: 2, title: "sh", key: "t2" }],
  tasks: [{ id: "task-0123456789abcdef0123456789abcdef", title: "Add the login page", agent: "coder-1", sessionID: "ses_coder" }],
  agents: { ses_main: "main" }, calls: (session, call) => session === "ses_main" && call === "call_1" ? "npm run dev &" : undefined,
}
const proc = (fields) => ({ pid: 4000, ancestors: [3999, 1], command: "node server.js", cwd: ROOT, ...fields })

test("who started a process: an agent's Bash call, a terminal tab, NurelCode itself, someone outside it, or another project", () => {
  const agent = serviceMarker({ project: ROOT, kind: "agent", session: "ses_main", call: "call_1" })
  assert.deepEqual(originOf(proc({ marker: agent }), context), { kind: "agent", label: "main · Bash", agent: "main", session: "ses_main", call: "call_1", command: "npm run dev &" })
  assert.deepEqual(originOf(proc({ marker: serviceMarker({ project: ROOT, kind: "agent", session: "ses_coder", call: "c" }) }), context),
    { kind: "agent", label: "coder-1 · Bash", agent: "coder-1", session: "ses_coder", call: "c", task: "task-0123456789abcdef0123456789abcdef" }, "a coder is known by its task's session")
  assert.equal(originOf(proc({ marker: serviceMarker({ project: ROOT, kind: "agent", session: "ses_x", call: "c" }) }), context).label, "an agent · Bash")
  assert.deepEqual(originOf(proc({ ancestors: [960, 950, 900, 1] }), context), { kind: "terminal", label: "terminal 2 · sh", terminal: "t2" }, "a tab's shell among its ancestors")
  assert.equal(originOf(proc({ marker: serviceMarker({ project: ROOT, kind: "terminal" }) }), context).label, "a terminal tab", "a tab's daemon whose shell has gone")
  assert.equal(originOf(proc({ marker: serviceMarker({ project: ROOT, kind: "shell" }) }), context).label, "a shell on the server")
  assert.deepEqual(originOf(proc({ workspace: ROOT }), context), { kind: "nurelcode", label: "NurelCode" }, "a gate run inherits the runtime's workspace")
  assert.deepEqual(originOf(proc({ ancestors: [900, 1], command: "/x/chrome-headless-shell --headless=new --remote-debugging-port=0 --user-data-dir=/tmp/nurel-view-abc" }), context),
    { kind: "nurelcode", label: "the app view's browser" })
  assert.deepEqual(originOf(proc({ pid: 900 }), context), { kind: "self", label: "NurelCode (this UI)" })
  assert.equal(originOf(proc({}), context).kind, "project", "in the project, started outside NurelCode")
  assert.equal(originOf(proc({ marker: serviceMarker({ project: "/elsewhere", kind: "agent", session: "s", call: "c" }) }), context).kind, "other", "another project's agent")
  assert.equal(originOf(proc({ cwd: "/home/me/other", workspace: "/home/me/other" }), context).kind, "other")
})

test("where a process works: a task's worktree with its title and coder, the main checkout, or a folder outside it", () => {
  assert.deepEqual(whereOf(`${ROOT}/.nurel/worktrees/task-0123456789abcdef0123456789abcdef/web`, context),
    { kind: "worktree", task: "task-0123456789abcdef0123456789abcdef", label: "worktree task-01234567 · Add the login page (coder-1)" })
  assert.deepEqual(whereOf(`${ROOT}/.nurel/worktrees/task-ffffffffffffffffffffffffffffffff`, context), { kind: "worktree", task: "task-ffffffffffffffffffffffffffffffff", label: "worktree task-ffffffff" })
  assert.deepEqual([whereOf(ROOT, context).label, whereOf(`${ROOT}/web`, context).label, whereOf("/home/me/notes", context).label, whereOf("/srv/x", context).label, whereOf("", context).label],
    ["main checkout", "main checkout · web", "~/notes", "/srv/x", "folder unknown"])
  assert.equal(whereOf("/home/me/shopping", context).kind, "outside", "a sibling folder with the project's name as a prefix is not inside it")
})

test("loopback, every interface or particular addresses, and the URL to open", () => {
  assert.deepEqual(scopeOf(["127.0.0.1", "::1"]), { kind: "loopback", label: "loopback" })
  assert.deepEqual(scopeOf(["0.0.0.0", "::"]), { kind: "all", label: "all interfaces" })
  assert.deepEqual(scopeOf(["192.168.231.32"]), { kind: "address", label: "192.168.231.32" })
  assert.deepEqual([serviceURL(["::1"], 8080), serviceURL(["0.0.0.0"], 3000), serviceURL(["192.168.231.32"], 9000), serviceURL(["fd00::5"], 9001)],
    ["http://localhost:8080", "http://localhost:3000", "http://192.168.231.32:9000", "http://[fd00::5]:9001"])
})

test("over SSH, each service's forward command reaches it as the same port on the user's machine", () => {
  const target = sshTarget({ SSH_CONNECTION: "10.0.0.7 50122 192.168.231.32 22" }, "system")
  assert.deepEqual(target, { user: "system", host: "192.168.231.32", port: 22 })
  assert.equal(forwardCommand({ port: 5173, addresses: ["127.0.0.1"] }, { host: "studio", alias: true }, { ipv4Loopback: true }),
    "ssh -L 127.0.0.1:5173:127.0.0.1:5173 studio")
  assert.equal(forwardCommand({ port: 5173, addresses: ["127.0.0.1"] }, target), "ssh -L 5173:localhost:5173 system@192.168.231.32")
  assert.equal(forwardCommand({ port: 8000, addresses: ["0.0.0.0", "::"] }, sshTarget({ SSH_CONNECTION: "10.0.0.7 50122 203.0.113.9 2222" }, "eddy")), "ssh -p 2222 -L 8000:localhost:8000 eddy@203.0.113.9")
  assert.equal(forwardCommand({ port: 9000, addresses: ["192.168.231.32"] }, target), "ssh -L 9000:192.168.231.32:9000 system@192.168.231.32", "one particular address is the target")
  assert.equal(forwardCommand({ port: 9001, addresses: ["fd00::5"] }, target), "ssh -L 9001:[fd00::5]:9001 system@192.168.231.32")
  assert.equal(forwardCommand({ port: 5173, addresses: ["::1"] }, sshTarget({ NURELCODE_SSH_HOST: "gpu-box", SSH_CONNECTION: "a b c d" }, "system")), "ssh -L 5173:localhost:5173 gpu-box", "an ssh config alias names its own user and port")
  assert.equal(forwardCommand({ port: 5173, addresses: ["::1"] }, sshTarget({ NURELCODE_SSH_HOST: "me@box.example.com:2200" }, "system")), "ssh -p 2200 -L 5173:localhost:5173 me@box.example.com")
  assert.equal(sshTarget({}, "system"), undefined, "not over SSH")
})

test("rows put this project's services first; others of the user's show only when asked, and only NurelCode's are stoppable", () => {
  const services = [
    { pid: 4000, port: 8080, addresses: ["0.0.0.0"], process: proc({ pid: 4000, name: "python3", uptime: 75, outputs: [], ancestors: [960, 950, 900] }) },
    { pid: 4001, port: 5173, addresses: ["127.0.0.1"], process: proc({ pid: 4001, name: "node", uptime: 4000, outputs: ["/tmp/dev.log"], marker: serviceMarker({ project: ROOT, kind: "agent", session: "ses_main", call: "call_1" }) }) },
    { pid: 4002, port: 3000, addresses: ["127.0.0.1"], process: proc({ pid: 4002, name: "ruby", uptime: 10, outputs: [] }) },
    { pid: 4003, port: 1234, addresses: ["127.0.0.1"], process: proc({ pid: 4003, name: "other", uptime: 10, outputs: [], cwd: "/srv/x" }) },
  ]
  const rows = serviceRows(services, context)
  assert.deepEqual(rows.map((row) => [row.port, row.origin.kind, row.owned, row.url]), [[3000, "project", false, "http://localhost:3000"], [5173, "agent", true, "http://localhost:5173"], [8080, "terminal", true, "http://localhost:8080"]])
  assert.deepEqual(serviceRows(services, { ...context, all: true }).map((row) => [row.port, row.ours]), [[3000, true], [5173, true], [8080, true], [1234, false]])
  assert.deepEqual(servicesSummary(rows), { count: 3, ports: ":3000 :5173 :8080" })
  assert.equal(servicesSummary([]), undefined)
})

test("a service whose folder was removed says so: a Godot web build's points at .nurel/godot/web/current, and x stops only what NurelCode started", () => {
  const build = `${ROOT}/.nurel/godot/web/web-1793184574935-5d6aeb7f (deleted)`
  const marker = serviceMarker({ project: ROOT, kind: "agent", session: "ses_main", call: "call_1" })
  const services = [
    { pid: 4010, port: 8792, addresses: ["0.0.0.0"], process: proc({ pid: 4010, name: "python3", command: `python3 -m http.server 8792 --directory ${build.replace(" (deleted)", "")}`, cwd: build, marker }) },
    { pid: 4011, port: 8791, addresses: ["0.0.0.0"], process: proc({ pid: 4011, name: "python3", cwd: build }) },
    { pid: 4012, port: 5173, addresses: ["127.0.0.1"], process: proc({ pid: 4012, cwd: `${ROOT}/web (deleted)`, marker }) },
    { pid: 4013, port: 3000, addresses: ["127.0.0.1"], process: proc({ pid: 4013, cwd: `${ROOT}/.nurel/godot/web/web-1793184574935-5d6aeb7f`, marker }) },
  ]
  assert.deepEqual(serviceRows(services, context).map((row) => [row.port, row.removed]), [
    [3000, undefined],
    [5173, "its folder was removed, so it serves nothing from there · x stops it"],
    [8791, "its folder was removed; serve .nurel/godot/web/current (current-<folder> for a project in a folder) instead"],
    [8792, "its folder was removed; serve .nurel/godot/web/current (current-<folder> for a project in a folder) instead · x stops it"],
  ])
})

test("the review gallery this UI serves lists as NurelCode's, never stoppable, its address with its token and its forward command", () => {
  const gallery = { port: 41234, url: "http://localhost:41234/?t=secret-token" }
  const served = { pid: 900, port: 41234, addresses: ["127.0.0.1"], process: proc({ pid: 900, name: "opencode", uptime: 30, outputs: [] }) }
  const other = { pid: 900, port: 41235, addresses: ["127.0.0.1"], process: proc({ pid: 900, name: "opencode", uptime: 30, outputs: [] }) }
  const rows = serviceRows([served, other], { ...context, gallery })
  assert.deepEqual(rows.map((row) => [row.port, row.origin.label, row.owned, row.url]), [
    [41234, "NurelCode review gallery (read-only)", false, gallery.url], [41235, "NurelCode (this UI)", false, "http://localhost:41235"]])
  assert.equal(forwardCommand(rows[0], { user: "me", host: "10.0.0.5", port: 22 }), "ssh -L 41234:localhost:41234 me@10.0.0.5")
  assert.equal(serviceRows([served], context)[0].origin.label, "NurelCode (this UI)", "without a gallery running the port is the UI's own")
})

test("the review gallery shared by o in /screens shows its network address with its token, and n in /services still never shares NurelCode's own servers", () => {
  const shared = { host: "192.168.231.32", port: 41234, url: "http://192.168.231.32:41234/?t=secret-token" }
  const gallery = { port: 41234, url: "http://localhost:41234/?t=secret-token", shared }
  // The gallery listens on its loopback port and, shared, on the network address at that port when free there, else another.
  const both = { pid: 900, port: 41234, addresses: ["127.0.0.1", "192.168.231.32"], process: proc({ pid: 900, name: "opencode", uptime: 30, outputs: [] }) }
  const [row] = serviceRows([both], { ...context, gallery, lan: "192.168.231.32" })
  assert.deepEqual([row.origin.label, row.origin.gallery, row.owned, row.url, row.network], ["NurelCode review gallery (read-only)", true, false, gallery.url, { url: shared.url, kind: "shared", port: 41234 }])
  const apart = serviceRows([{ ...both, addresses: ["127.0.0.1"] }, { ...both, port: 41240, addresses: ["192.168.231.32"] }], { ...context, gallery: { ...gallery, shared: { ...shared, port: 41240, url: "http://192.168.231.32:41240/?t=secret-token" } } })
  assert.deepEqual(apart.map((item) => [item.port, item.origin.label, item.network?.url]), [[41234, "NurelCode review gallery (read-only)", "http://192.168.231.32:41240/?t=secret-token"],
    [41240, "NurelCode review gallery (read-only)", "http://192.168.231.32:41240/?t=secret-token"]], "a share on another port is the gallery's too, never the UI's own")
  assert.match(shareRefusal({ ...row, network: undefined, service: { process: { start: "1" } } }, "192.168.231.32"), /NurelCode's own servers are not shared/)
  assert.match(shareRefusal({ name: "opencode", pid: 900, port: 41235, addresses: ["127.0.0.1"], origin: { kind: "self", label: "NurelCode (this UI)" }, service: { process: { start: "1" } } }, "192.168.231.32"), /NurelCode's own servers are not shared/)
  // o shares the gallery only on one network address of this machine.
  assert.equal(galleryShareRefusal("192.168.231.32"), undefined)
  assert.equal(galleryShareRefusal("100.101.102.103"), undefined)
  assert.match(galleryShareRefusal(undefined), /^This machine has no network address to share the review gallery on/)
  for (const address of ["0.0.0.0", "127.0.0.1", "169.254.3.4", "::", "fe80::1", "box.local"]) assert.match(galleryShareRefusal(address), /one network address of this machine, not /, address)
  const question = galleryShareQuestion("192.168.231.32", 41234)
  assert.equal(question.title, "Open the review gallery on your network?")
  assert.match(question.message, /read-only, at http:\/\/192\.168\.231\.32:41234 .*private token.*o again stops it/s)
})

test("a shared service shows its network address and the sidebar marks it; the share's own listener is no row; one on every interface is on the network itself", () => {
  const dev = { pid: 4001, port: 5173, addresses: ["127.0.0.1"], process: proc({ pid: 4001, name: "node", start: "777", uptime: 40, outputs: [], ancestors: [960, 950, 900] }) }
  const wide = { pid: 4002, port: 8080, addresses: ["0.0.0.0"], process: proc({ pid: 4002, name: "python3", start: "778", uptime: 40, outputs: [], ancestors: [960, 950, 900] }) }
  const bound = { pid: 4003, port: 9000, addresses: ["192.168.231.32"], process: proc({ pid: 4003, name: "ruby", start: "779", uptime: 40, outputs: [], ancestors: [960, 950, 900] }) }
  // This UI's forwarder listens on the network address at the share's port.
  const forwarder = { pid: 900, port: 5174, addresses: ["192.168.231.32"], process: proc({ pid: 900, name: "opencode", uptime: 40, outputs: [] }) }
  const address = { address: "192.168.231.32", name: "en0", label: "your network (default route)", via: "route" }
  const shares = [{ pid: 4001, port: 5173, start: "777", host: "192.168.231.32", address, listen: 5174, url: "http://192.168.231.32:5174" }]
  const rows = serviceRows([dev, wide, bound, forwarder], { ...context, shares, lan: "192.168.231.32" })
  assert.deepEqual(rows.map((row) => [row.port, row.network]), [[5173, { url: "http://192.168.231.32:5174", kind: "shared", port: 5174, address }],
    [8080, { url: "http://192.168.231.32:8080", kind: "direct" }], [9000, { url: "http://192.168.231.32:9000", kind: "direct" }]])
  assert.deepEqual(servicesSummary(rows), { count: 3, ports: ":5173 ⇄ lan:5174 :8080 :9000" })
  assert.equal(servicesSummary(serviceRows([dev, { ...forwarder, port: 5173 }], { ...context, shares: [{ ...shares[0], listen: 5173, url: "http://192.168.231.32:5173" }], lan: "192.168.231.32" })).ports, ":5173 ⇄ lan")
  assert.equal(serviceRows([wide], context)[0].network, undefined, "no network address here: nothing to show")
  assert.equal(serviceRows([forwarder], context).length, 1, "without a share the UI's listener is its own row")
  assert.deepEqual(serviceRows([dev, forwarder], { ...context, closing: [{ host: "192.168.231.32", listen: 5174 }], lan: "192.168.231.32" }).map((row) => [row.port, row.network]), [[5173, undefined]],
    "a share's listener still closing when the ports were read is no row either, and its service is no longer shared")
})

test("only a loopback service on port 1024 or above that NurelCode is not itself is shared, on a network address, after a question naming who started it", () => {
  const row = (fields) => ({ name: "node", pid: 4001, port: 5173, addresses: ["127.0.0.1", "::1"], origin: { kind: "agent", label: "main · Bash" }, owned: true, service: { process: { start: "777" } }, ...fields })
  assert.equal(shareRefusal(row(), "192.168.231.32"), undefined)
  assert.deepEqual(shareTarget(row()), { host: "127.0.0.1", port: 5173 })
  assert.deepEqual(shareTarget(row({ addresses: ["::1"] })), { host: "::1", port: 5173 })
  assert.deepEqual(shareTarget(row({ addresses: ["::ffff:127.0.0.1"] })), { host: "127.0.0.1", port: 5173 })
  assert.equal(shareRefusal(row({ port: 80 }), "192.168.231.32"), "Ports below 1024 are not shared (:80)")
  assert.match(shareRefusal(row({ network: { kind: "direct", url: "http://192.168.231.32:5173" } }), "192.168.231.32"), /already listens on the network: http:\/\/192\.168\.231\.32:5173$/)
  assert.match(shareRefusal(row({ origin: { kind: "self", label: "NurelCode review gallery (read-only)" } }), "192.168.231.32"), /NurelCode's own servers are not shared/)
  assert.match(shareRefusal(row({ addresses: ["10.1.2.3"] }), "192.168.231.32"), /no loopback address/)
  assert.match(shareRefusal(row(), undefined), /^This machine has no network address to share on/)
  assert.deepEqual(shareQuestion(row(), "192.168.231.32"), { title: "Share node on :5173 on your network?",
    message: "Anyone on your network can open http://192.168.231.32:5173 (or the next free port) while NurelCode runs; it stops when node stops, when you press n again, or when NurelCode exits.\nNurelCode adds no password or token: whatever node lets a visitor read or change there, anyone who reaches that address can, over plain HTTP.\npid 4001 · started by main · Bash.",
    firewall: undefined })
  assert.match(shareQuestion(row({ owned: false, origin: { kind: "project", label: "not NurelCode (started outside it)" } }), "192.168.231.32").message, /NurelCode did not start pid 4001 \(not NurelCode \(started outside it\)\): share it only if you know what it serves\.$/)
  // A public address says so plainly, never "your network", and asks a second time.
  const exposed = shareQuestion(row(), "203.0.113.1", undefined, true)
  assert.equal(exposed.title, "Share node on :5173 on the internet?")
  assert.match(exposed.message, /^This address is reachable from the internet: anyone anywhere who finds http:\/\/203\.0\.113\.1:5173 /)
  assert.doesNotMatch(`${exposed.title}\n${exposed.message}`, /your network/)
  assert.equal(exposed.again, "Press Enter again to share it on the internet; esc cancels.")
  assert.equal(shareQuestion(row(), "192.168.231.32").again, undefined, "a private address is shared on the first Enter")
  assert.deepEqual(shareNote({ name: "node", port: 5173 }, { url: "http://203.0.113.1:5173", listen: 5173, address: { public: true } }, undefined, undefined),
    { text: "Sharing node at http://203.0.113.1:5173, which is reachable from the internet. n stops it.", variant: "warning" })
})

test("the share dialog names each address with its interface and network, and says plainly what the firewall keeps out and how to let devices in", () => {
  const row = { name: "python3", pid: 25988, port: 8642, owned: false, origin: { kind: "other", label: "not this project" } }
  assert.equal(addressChoice({ address: "192.168.231.183", name: "en0", label: "your network (default route)" }), "192.168.231.183 · en0 · your network (default route)")
  assert.equal(addressChoice({ address: "10.237.118.38", name: "feth123", label: "ZeroTier" }), "10.237.118.38 · feth123 · ZeroTier")
  const blocked = shareQuestion(row, "192.168.231.183", { system: "macos", blocks: "all" })
  assert.match(blocked.message, /^Anyone on your network can open http:\/\/192\.168\.231\.183:8642 /)
  assert.equal(blocked.firewall, "Your Mac's firewall blocks all incoming connections, so other devices can't open this until you allow them: System Settings → Network → Firewall → Options → turn off 'Block all incoming connections' (macOS may then ask to allow nurelcode: choose Allow).")
  assert.equal(firewallNote({ system: "macos", blocks: "apps" }, 8642), "Your Mac's firewall is on: if macOS asks whether nurelcode may accept incoming connections, choose Allow, or other devices can't open this.")
  assert.equal(firewallNote({ system: "ufw", blocks: "rules" }, 8643), "ufw is active here: other devices can open this only if a ufw rule allows port 8643 (sudo ufw allow 8643/tcp).")
  assert.equal(firewallNote({ system: "firewalld", blocks: "rules" }, 8643), "firewalld is running here: other devices can open this only if its zone allows port 8643 (sudo firewall-cmd --add-port=8643/tcp).")
  assert.equal(firewallNote(undefined, 8642), undefined, "off or unreadable: nothing to say")
})

test("once a share runs its note says where to open it, that it is blocked and how to allow it, and where its address went; a failed share says why", () => {
  const row = { name: "python3", port: 8642 }
  const share = { url: "http://192.168.231.183:8642", listen: 8642 }
  assert.deepEqual(shareNote(row, share, undefined, undefined), { variant: "success", text: "Sharing python3 at http://192.168.231.183:8642. Open it from another device on your network. n stops it." })
  assert.deepEqual(shareNote(row, share, undefined, { confirmed: true, via: "pbcopy" }), { variant: "success",
    text: "Sharing python3 at http://192.168.231.183:8642. Open it from another device on your network. n stops it. Copied its address with pbcopy." })
  assert.match(shareNote(row, share, undefined, { confirmed: true, via: "mac" }).text, / n stops it\. Its address is on your Mac's clipboard\.$/)
  assert.doesNotMatch(shareNote(row, share, undefined, { confirmed: false, via: "tmux" }).text, /copied|clipboard/i, "an unconfirmed copy is the Copy panel's to explain")
  const blocked = shareNote(row, { ...share, url: "http://192.168.231.183:8643", listen: 8643 }, { system: "macos", blocks: "all" }, { confirmed: true, via: "pbcopy" })
  assert.equal(blocked.variant, "warning")
  assert.match(blocked.text, /^Sharing python3 at http:\/\/192\.168\.231\.183:8643, but it is blocked\. Your Mac's firewall blocks all incoming connections, .*turn off 'Block all incoming connections'.* n stops it\. Copied its address with pbcopy\.$/)
  assert.match(shareNote(row, share, { system: "ufw", blocks: "rules" }).text, /^Sharing python3 at .*on your network\. ufw is active here: .*sudo ufw allow 8642\/tcp\)\. n stops it\.$/)
  assert.equal(shareFailure(row, "192.168.231.183", Object.assign(new Error("listen EADDRNOTAVAIL"), { code: "EADDRNOTAVAIL" })),
    "Could not share python3 on :8642 at 192.168.231.183: 192.168.231.183 is no longer an address of this machine (did the network change?): press n to choose again")
  assert.equal(shareFailure(row, "192.168.231.183", new Error("No port free on 192.168.231.183 from 8642 to 8662")), "Could not share python3 on :8642 at 192.168.231.183: No port free on 192.168.231.183 from 8642 to 8662")
  assert.equal(shareFailure(row, "192.168.231.183", Object.assign(new Error("listen EACCES"), { code: "EACCES" })), "Could not share python3 on :8642 at 192.168.231.183: the system did not allow listening on 192.168.231.183")
  assert.equal(shareFailure(row, undefined, new Error("This machine has no network address to share on")), "Could not share python3 on :8642: This machine has no network address to share on")
})

test("a share ends once its process no longer listens on its port, or its pid is another process's: never a process that took the port later", () => {
  const share = { pid: 4001, port: 5173, start: "777" }
  const listening = (fields) => ({ pid: 4001, port: 5173, addresses: ["127.0.0.1"], process: { pid: 4001, start: "777", ...fields.process }, ...fields })
  assert.deepEqual(endedShares([share], [listening({})]), [], "still the same process on the same port")
  assert.deepEqual(endedShares([share], []), [share], "the service stopped")
  assert.deepEqual(endedShares([share], [listening({ port: 5180 })]), [share], "it moved to another port")
  assert.deepEqual(endedShares([share], [listening({ process: { start: "999" } })]), [share], "the pid was reused by another process")
  assert.deepEqual(endedShares([share], [listening({ pid: 5000, process: { pid: 5000, start: "777" } })]), [share], "another process took the port")
})

test("a service with unreadable process identity cannot be shared", () => {
  const row = { name: "node", pid: 4001, port: 5173, addresses: ["127.0.0.1"], origin: { kind: "agent" } }
  for (const start of [undefined, null, ""]) {
    assert.match(shareRefusal({ ...row, service: { process: { start } } }, "192.168.231.32") ?? "", /process.*identity.*refresh/i)
  }
  assert.match(shareRefusal(row, "192.168.231.32") ?? "", /process.*identity.*refresh/i)
  assert.equal(shareRefusal({ ...row, service: { process: { start: "777" } } }, "192.168.231.32"), undefined)
})

test("unknown process starts cannot keep a share alive when metadata is missing", () => {
  for (const start of [undefined, null, ""]) {
    const share = { pid: 4001, port: 5173, start }
    assert.deepEqual(endedShares([share], [{ pid: 4001, port: 5173, process: { start } }]), [share])
  }
})

test("uptime reads as seconds, minutes, hours or days", () => {
  assert.deepEqual([45, 125, 3 * 3600 + 5 * 60, 2 * 86400 + 4 * 3600 + 10].map(uptimeLabel), ["45s", "2m", "3h 5m", "2d 4h"])
})

test("a stop refuses a process NurelCode did not start and one that is no longer the process listed; TERM, then KILL if it stays", async (t) => {
  const proc = await fakeProc(t, [{ pid: 4242, ppid: 1, name: "node", start: 7000, argv: ["node", "server.js"], cwd: ROOT }])
  const service = { pid: 4242, port: 5173, process: { pid: 4242, start: "7000" } }
  const signals = []
  const living = new Set([4242])
  const state = { stubborn: false }
  const kill = (pid, signal) => {
    if (signal === 0) { if (!living.has(pid)) throw Object.assign(new Error("gone"), { code: "ESRCH" }); return true }
    signals.push(signal)
    if (signal === "SIGKILL" || signal === "SIGTERM" && !state.stubborn) living.delete(pid)
    return true
  }
  await assert.rejects(stopService(service, { platform: "linux", proc, kill, allowed: () => false }), /was not started by NurelCode/)
  assert.deepEqual(signals, [])
  assert.deepEqual(await stopService({ ...service, process: { start: "6999" } }, { platform: "linux", proc, kill, allowed: () => true }), { stopped: true, forced: false, gone: true }, "another process took its pid")
  assert.deepEqual(signals, [])
  assert.deepEqual(await stopService(service, { platform: "linux", proc, kill, allowed: (current) => current.cwd === ROOT }), { stopped: true, forced: false })
  assert.deepEqual(signals, ["SIGTERM"])
  living.add(4242)
  state.stubborn = true
  assert.deepEqual(await stopService(service, { platform: "linux", proc, kill, allowed: () => true, graceMs: 300 }), { stopped: true, forced: true })
  assert.deepEqual(signals, ["SIGTERM", "SIGTERM", "SIGKILL"])
})

test("before KILL a stop asks again whether the process is still one it may stop: one that moved to another project after TERM is not killed", async () => {
  const marker = serviceMarker({ project: ROOT, kind: "agent", session: "ses_coder", call: "call_1" })
  const start = "Fri Oct 23 13:00:00 2026"
  // A process that outlives TERM, and after TERM works elsewhere (ownership) or is another process (start).
  const stop = async (change) => {
    const state = { termed: false, living: true, signals: [], asked: [] }
    const run = async (command, args) => {
      const moved = state.termed && change === "ownership"
      if (command === "lsof") return `p4242\nfcwd\ntDIR\nn${moved ? "/home/me/other" : ROOT}\n`
      if (args.includes("pid=,ppid=,pgid=,tty=,time=,comm=")) return " 4242 1 4241 ?? 0:00.10 /usr/local/bin/node\n"
      if (args.includes("pid=,ppid=,lstart=,etime=,command=")) return ` 4242 1 ${state.termed && change === "start" ? "Fri Oct 23 14:00:00 2026" : start}   00:10 node server.js\n`
      if (args.includes("pid=,stat=,lstart=")) return ` 4242 S    ${state.termed && change === "start" ? "Fri Oct 23 14:00:00 2026" : start}   \n`
      return ` 4242 node server.js ${SERVICE_VARIABLE}=${marker}\n`
    }
    const kill = (pid, signal) => {
      if (signal === 0) { if (!state.living) throw Object.assign(new Error("gone"), { code: "ESRCH" }); return true }
      state.signals.push(signal)
      if (signal === "SIGTERM") state.termed = true
      if (signal === "SIGKILL") state.living = false
      return true
    }
    // An answer that is a promise, as the team's checks give, is waited for.
    const allowed = async (current) => {
      state.asked.push(current.cwd)
      return current.cwd === ROOT && current.marker === marker
    }
    const result = await stopService({ pid: 4242, process: { pid: 4242, start } }, { platform: "darwin", run, kill, graceMs: 0, allowed })
    return { result, signals: state.signals, asked: state.asked }
  }
  assert.deepEqual(await stop("none"), { result: { stopped: true, forced: true }, signals: ["SIGTERM", "SIGKILL"], asked: [ROOT, ROOT] })
  assert.deepEqual(await stop("start"), { result: { stopped: true, forced: false }, signals: ["SIGTERM"], asked: [ROOT] }, "its pid is another process's now")
  assert.deepEqual(await stop("ownership"), { result: { stopped: false, forced: false, refused: true }, signals: ["SIGTERM"], asked: [ROOT, "/home/me/other"] })
})

// A stop through finite fixture boundaries only (no real reads or signals): an owned process that
// outlives TERM unless told otherwise. `exits` names the signal it exits just before (it answers
// ESRCH), `denies` one it refuses (EPERM); `readFails` makes the identity read before TERM ("first")
// or before KILL ("later") fail with that error, `presence` says what kill(pid, 0) answers then.
async function finiteStop({ exits, denies, readFails, failure, presence = "live" } = {}) {
  const marker = serviceMarker({ project: ROOT, kind: "agent", session: "ses_coder", call: "call_1" })
  const start = "Fri Oct 23 13:00:00 2026"
  const state = { termed: false, living: true, signals: [], probes: 0, asked: 0 }
  const run = async (command, args) => {
    if (command === "lsof") return `p4242\nfcwd\ntDIR\nn${ROOT}\n`
    if (args.includes("pid=,ppid=,pgid=,tty=,time=,comm=")) return " 4242 1 4241 ?? 0:00.10 /usr/local/bin/node\n"
    if (args.includes("pid=,ppid=,lstart=,etime=,command=")) {
      if (readFails === (state.termed ? "later" : "first")) throw Object.assign(new Error("identity read failed"), { code: failure })
      return ` 4242 1 ${start}   00:10 node server.js\n`
    }
    if (args.includes("pid=,stat=,lstart=")) return ` 4242 S    ${start}   \n`
    return ` 4242 node server.js ${SERVICE_VARIABLE}=${marker}\n`
  }
  const kill = (pid, name) => {
    if (name === 0) {
      state.probes += 1
      if (readFails && presence === "gone") throw Object.assign(new Error("no such process"), { code: "ESRCH" })
      if (readFails && presence === "unknown") throw Object.assign(new Error("not permitted"), { code: "EPERM" })
      if (!state.living) throw Object.assign(new Error("no such process"), { code: "ESRCH" })
      return true
    }
    state.signals.push(name)
    if (name === exits) { state.living = false; throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" }) }
    if (name === denies) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" })
    if (name === "SIGTERM") state.termed = true
    if (name === "SIGKILL") state.living = false
    return true
  }
  const outcome = await stopService({ pid: 4242, process: { pid: 4242, start } }, { platform: "darwin", run, kill, graceMs: 0,
    allowed: async (current) => { state.asked += 1; return current.cwd === ROOT && current.marker === marker } })
    .then((value) => ({ value }), (error) => ({ error: error.code ?? error.message }))
  return { ...outcome, signals: state.signals, probes: state.probes, asked: state.asked }
}

test("a process that exits just before TERM has stopped, quietly (ESRCH); one that refuses TERM (EPERM) is still an error", async () => {
  assert.deepEqual(await finiteStop({ exits: "SIGTERM" }), { value: { stopped: true, forced: false, gone: true }, signals: ["SIGTERM"], probes: 0, asked: 1 })
  assert.deepEqual(await finiteStop({ denies: "SIGTERM" }), { error: "EPERM", signals: ["SIGTERM"], probes: 0, asked: 1 })
})

test("a process that exits after TERM, just before KILL, has stopped (ESRCH); one that refuses KILL (EPERM) is still an error", async () => {
  assert.deepEqual(await finiteStop({ exits: "SIGKILL" }), { value: { stopped: true, forced: false }, signals: ["SIGTERM", "SIGKILL"], probes: 0, asked: 2 })
  assert.deepEqual(await finiteStop({ denies: "SIGKILL" }), { error: "EPERM", signals: ["SIGTERM", "SIGKILL"], probes: 0, asked: 2 })
  assert.deepEqual(await finiteStop(), { value: { stopped: true, forced: true }, signals: ["SIGTERM", "SIGKILL"], probes: 1, asked: 2 }, "one that outlives TERM is killed")
})

test("a failed read of a process is an answer only when the pid is separately found to be no process (ESRCH): it has stopped; a live one, or one the system will not say, refuses with the read's error and gets no signal", async () => {
  for (const failure of [1, "EACCES", "EIO"]) {
    assert.deepEqual(await finiteStop({ readFails: "first", failure, presence: "gone" }), { value: { stopped: true, forced: false, gone: true }, signals: [], probes: 1, asked: 0 }, `${failure}: it exited as it was read`)
    for (const presence of ["live", "unknown"]) assert.deepEqual(await finiteStop({ readFails: "first", failure, presence }), { error: failure, signals: [], probes: 1, asked: 0 }, `${failure}, ${presence}`)
    assert.deepEqual(await finiteStop({ readFails: "later", failure, presence: "gone" }), { value: { stopped: true, forced: false }, signals: ["SIGTERM"], probes: 1, asked: 1 }, `${failure}: it exited after TERM`)
    assert.deepEqual(await finiteStop({ readFails: "later", failure, presence: "live" }), { error: failure, signals: ["SIGTERM"], probes: 1, asked: 1 }, `${failure}: no KILL for a process it cannot read`)
  }
})

test("a log's tail is its last lines, a cut first line left out", async (t) => {
  const folder = await scratch(t)
  const file = path.join(folder, "dev.log")
  await writeFile(file, `${"x".repeat(100)}\n${Array.from({ length: 60 }, (_, index) => `line ${index}`).join("\n")}\n`)
  assert.deepEqual(await readTail(file, { lines: 3 }), ["line 57", "line 58", "line 59"])
  assert.deepEqual((await readTail(file, { bytes: 20 }))[0], "line 58", "the cut line before is dropped")
})

test("a real server started with an agent's marker is listed on this machine with its port, folder and marker, then stopped", { skip: !["darwin", "linux"].includes(process.platform) }, async (t) => {
  const folder = await scratch(t)
  const marker = serviceMarker({ project: folder, kind: "agent", session: "ses_live", call: "call_live" })
  const child = spawn(process.execPath, ["-e", "require('http').createServer((q, s) => s.end('ok')).listen(0, '127.0.0.1', function () { console.log(this.address().port) })"],
    { cwd: folder, env: { ...process.env, [SERVICE_VARIABLE]: marker }, stdio: ["ignore", "pipe", "inherit"] })
  t.after(() => child.kill("SIGKILL"))
  const [chunk] = await once(child.stdout, "data")
  const port = Number(String(chunk).trim())
  const listed = (await listServices()).find((service) => service.pid === child.pid)
  assert.equal(listed?.port, port)
  assert.deepEqual([listed.addresses, listed.process.cwd, listed.process.marker, listed.process.ancestors[0]], [["127.0.0.1"], folder, marker, process.pid])
  const row = serviceRows([listed], { root: folder, key: projectKey(folder), self: undefined })[0]
  assert.deepEqual([row.origin.kind, row.owned, row.where.label], ["agent", true, "main checkout"])
  const exited = once(child, "exit")
  assert.deepEqual(await stopService(listed, { allowed: (current) => readMarker(current.marker)?.project === projectKey(folder) }), { stopped: true, forced: false })
  await exited
})
