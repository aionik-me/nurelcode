import { test } from "node:test"
import assert from "node:assert/strict"
import { terminalRestore } from "../src/signals.js"
import { endedHow, lastWords, readDiagnosis, reconnecting, screenAfter } from "../src/ssh-session.js"
import { createScreen } from "../src/ui/terminal-screen.js"

const MODES = "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?1004l\x1b[?2004l"
const KEYS = `${MODES}\x1b[<u\x1b[>4;0m\x1b[?25h`
const FRESH = { alternate: false, tail: "", text: "" }

// Scrolls the screen by a line from its last row: only a reset scroll region moves the top line into the scrollback.
const scrolls = (screen) => {
  const before = screen.history
  screen.write("\x1b[24;1H\n")
  return screen.history > before
}

test("after a drop on the alternate screen, the terminal leaves it, resets the scroll region and colors, and what follows starts at the top of a clear screen", () => {
  const restore = terminalRestore(255, null, "alternate")
  assert.equal(restore, `${KEYS}\x1b[?1049l\x1b[0m\x1b[r\x1b[H\x1b[2J`)
  // The shell's screen with two lines on it, then tmux on the alternate screen: a scroll region, its
  // cursor saved low down with ESC 7, which Terminal.app (and this screen) keeps in the slot leaving
  // the alternate screen restores from.
  const screen = createScreen({ cols: 40, rows: 24 })
  screen.write("$ ls\r\nnotes.txt\r\n")
  screen.write("\x1b[?1049h\x1b[1;23r\x1b[2J\x1b[Hpane\x1b[24;1H[0] bash\x1b[20;5H\x1b[31m\x1b7\x1b[10;1H")
  screen.write(restore)
  assert.equal(screen.alternate, false)
  screen.write("nurelcode ssh: connection to box lost\r\n$ ")
  assert.deepEqual(screen.text().slice(0, 3), ["nurelcode ssh: connection to box lost", "$", ""], "the message at the top, wherever tmux saved its cursor")
  assert.ok(screen.text().slice(2).every((line) => line === ""), "nothing left lower down")
  assert.equal(screen.styleOf(screen.view()[0].styles[0]).fg, undefined, "no color tmux saved with its cursor")
  assert.ok(scrolls(screen), "the scroll region is reset")
})

test("after a drop on the shell's screen, what follows continues below HOST's last output: nothing erased, the cursor kept, the scroll region and colors reset", () => {
  const restore = terminalRestore(255, null, "main")
  assert.equal(restore, `${KEYS}\x1b[0m\x1b7\x1b[r\x1b8\r\n`)
  assert.ok(!restore.includes("\x1b[?1049l"), "leaving an alternate screen it is not on would move the cursor to the slot ESC 7 saved")
  const screen = createScreen({ cols: 40, rows: 24 })
  screen.write("$ ssh box\r\nbox$ ls\r\nfile\r\n\x1b[2;22r\x1b[4;1Hbox$ \x1b[31m")
  screen.write(restore)
  screen.write("lost")
  assert.deepEqual(screen.text().slice(0, 6), ["$ ssh box", "box$ ls", "file", "box$", "lost", ""])
  assert.equal(screen.styleOf(screen.view()[4].styles[0]).fg, undefined, "HOST's color is off")
  assert.ok(scrolls(screen), "the scroll region is reset")
})

test("a launcher whose runtime died, with no screen known, leaves the alternate screen and resets the scroll region where the cursor stands; a clean end keeps its screen", () => {
  assert.equal(terminalRestore(255, null), `${KEYS}\x1b[?1049l\x1b7\x1b[r\x1b8\x1b[0m\r\n`)
  assert.equal(terminalRestore(0), MODES)
})

test("ssh's output tells whether HOST is on the alternate screen, from every mode a set or reset names", () => {
  assert.deepEqual(screenAfter(FRESH, "\x1b[c\x1b]10;?\x07\x1b[?1h\x1b=\x1b[?1049h\x1b[1;23r\x1b[Hpane\r\n\x1b7"), { alternate: true, tail: "", text: "pane\r\n" }, "tmux, after its queries")
  assert.equal(screenAfter(FRESH, "\x1b[?1049;25h").alternate, true, "the switch first in a list")
  assert.equal(screenAfter(FRESH, "\x1b[?25;1h\x1b[?1000;1047;2004h").alternate, true, "in the middle of one")
  assert.equal(screenAfter(FRESH, "\x1b[?47h").alternate, true)
  assert.equal(screenAfter({ alternate: true, tail: "", text: "" }, "\x1b[?1049;25l").alternate, false, "leaving it in a list")
  assert.equal(screenAfter({ alternate: true, tail: "", text: "" }, "\x1b[?25;1000l").alternate, true, "a list without it")
  assert.equal(screenAfter({ alternate: true, tail: "", text: "" }, "\x1bc").alternate, false, "a full reset")
  assert.equal(screenAfter(FRESH, "\x1b[?1049$p\x1b[1049h").alternate, false, "a mode asked about, a mode that is not private")
  assert.equal(screenAfter(FRESH, "\x1b]0;\x1b[?1049h is not a title\x07").alternate, true, "an escape ends a title")
  assert.equal(screenAfter(FRESH, "\x1b]0;vim \x07$ ").alternate, false)
  assert.equal(screenAfter(FRESH, "\x1bPtmux;\x1b\x1b[?1049h\x1b\\").alternate, false, "a passthrough string is not read")
  assert.deepEqual(screenAfter(FRESH, "\x1b[?1049h\x1b[2Jvim\x1b[?1049l$ "), { alternate: false, tail: "", text: "$ " }, "back on the shell's screen")
})

test("a mode switch cut between two reads is read once the rest arrives", () => {
  const each = (parts, from = FRESH) => parts.reduce(screenAfter, from)
  assert.deepEqual(each(["\x1b[?10", "49h\x1b[2J"]), { alternate: true, tail: "", text: "" })
  assert.equal(screenAfter(FRESH, "\x1b[?1049;2").tail, "\x1b[?1049;2", "a list waits for its end")
  assert.equal(each(["\x1b[?1049;2", "5h"]).alternate, true)
  assert.equal(each(["\x1b[?25;10", "49l"], { alternate: true, tail: "", text: "" }).alternate, false)
  assert.equal(each(["x\x1b", "[?1049;25h"]).alternate, true, "cut after the escape")
  assert.equal(each(["\x1b", "c"], { alternate: true, tail: "", text: "" }).alternate, false)
  assert.equal(screenAfter(FRESH, "\x1b]0;title").tail, "\x1b]0;title", "an unfinished title waits for its end")
  assert.equal(each(["\x1bPtmux;\x1b\x1b[?10", "49h\x1b\\"]).alternate, false, "a passthrough string cut short stays unread")
  assert.equal(screenAfter(FRESH, `\x1bP${"x".repeat(5000)}`).tail, "", "a string never ended is not held without bound")
})

test("what HOST said last is the text it left since its last screen switch or clear, without escape sequences, kept past the restore that may clear it", () => {
  const each = (parts, from = FRESH) => parts.reduce(screenAfter, from)
  // A host attach that fails before its UI starts: its error is all it wrote, through the terminal ssh -t gave it.
  const failed = each(["\x1b]0;nurelcode\x07", "/home/me/x does not exist on this ma", "chine: create it first\r\n"])
  assert.equal(failed.text, "/home/me/x does not exist on this machine: create it first\r\n")
  assert.deepEqual(lastWords(failed.text), ["/home/me/x does not exist on this machine: create it first"])
  // A UI that drew on the alternate screen and left it said nothing after: its screen is not its words.
  assert.equal(each(["Starting…\r\n\x1b[?1049h\x1b[2J\x1b[1;1H\x1b[31mUI\x1b[0m", "\x1b[?1049l"]).text, "")
  assert.deepEqual(lastWords(each(["\x1b[?1049h\x1b[HUI", "\x1b[?1049l\x1b[0mhost ended: out of memory\r\n"]).text), ["host ended: out of memory"])
  // A clear or a full reset forgets what came before; a title, a color or a cursor move is no text.
  assert.equal(each(["old\r\n\x1b[2J\x1b[Hnew\x1b[1mer\x1b[m"]).text, "newer")
  assert.equal(each(["old\r\n\x1bcnew"]).text, "new")
  assert.equal(screenAfter(FRESH, "x".repeat(5000)).text.length, 4096, "bounded")
})

test("HOST's last words are its last three lines with text, a progress line as it ends, without ssh's own line about the connection closing", () => {
  assert.deepEqual(lastWords("login banner\none\r\n\r\ntwo\r\nloading 10%\rloading 100%\r\nthree\x07\r\nShared connection to box closed.\r\n"), ["two", "loading 100%", "three"])
  assert.deepEqual(lastWords("Connection to box closed.\r\n"), [])
  assert.deepEqual(lastWords(""), [])
})

test("ssh's end is the user's when this process passed a hangup, Ctrl+C or TERM on to it, though OpenSSH exits 255 and its shared connection ends with it", () => {
  assert.deepEqual(endedHow({ code: 255, stderr: "Shared connection to box closed.\r\n", dropped: true, forwarded: "SIGHUP" }), { kind: "quit", reason: "SIGHUP" })
  assert.deepEqual(endedHow({ code: 255, stderr: "client_loop: send disconnect: Broken pipe\r\n", forwarded: "SIGTERM" }), { kind: "quit", reason: "SIGTERM" })
  assert.deepEqual(endedHow({ code: 255, stderr: "Shared connection to box closed.\r\n", dropped: true }), { kind: "lost", reason: "connection closed" }, "the same end with nothing passed on is a drop")
  assert.deepEqual(endedHow({ code: null, signal: "SIGSEGV", forwarded: "SIGTERM" }), { kind: "failed", reason: "SIGSEGV" }, "ssh dying of its own signal is still a failure")
})

test("a refused sign-in is told only from a try that never signed in: a mistyped password's words kept from the sign-in never stop a reconnect", () => {
  const signIn = "me@box's password: \r\nPermission denied, please try again.\r\nme@box's password: \r\n"
  assert.deepEqual(endedHow({ code: 255, stderr: `${signIn}Shared connection to box closed.\r\n`, dropped: true }), { kind: "lost", reason: "connection closed" })
  assert.deepEqual(endedHow({ code: 255, stderr: `${signIn}client_loop: send disconnect: Broken pipe\r\n` }), { kind: "lost", reason: "broken pipe" })
  assert.deepEqual(endedHow({ code: 255, stderr: `${signIn}me@box: Permission denied (publickey,password).\r\n`, connected: false }), { kind: "auth", reason: "permission denied" })
})

test("a command on HOST that says Connection refused and ends with 255 failed; only ssh's own words about the connection make it a drop", () => {
  // curl on HOST, its error output passed on by ssh, and a script that ends with 255.
  const curl = "curl: (7) Failed to connect to localhost port 8080 after 0 ms: Connection refused\r\n"
  assert.deepEqual(endedHow({ code: 255, stderr: curl }), { kind: "failed", reason: "exit 255" })
  assert.deepEqual(endedHow({ code: 255, stderr: `${curl}Shared connection to box closed.\r\n` }), { kind: "failed", reason: "exit 255" }, "ssh's line about a normal end is no drop")
  for (const [said, reason] of [["Connection timed out\n", "exit 255"], ["error: Broken pipe\n", "exit 255"], ["read: Connection reset by peer\n", "exit 255"]])
    assert.deepEqual(endedHow({ code: 255, stderr: said }), { kind: "failed", reason }, said)
  // ssh's own lines, after what the command said, still tell a drop.
  for (const [said, reason] of [
    ["Timeout, server box not responding.\r\n", "no answer to keepalives"],
    ["client_loop: send disconnect: Broken pipe\r\n", "broken pipe"],
    ["packet_write_wait: Connection to 10.0.0.1 port 22: Broken pipe\r\n", "broken pipe"],
    ["Read from remote host box: Connection reset by peer\r\n", "connection reset"],
    ["Connection to box closed by remote host.\r\n", "closed by the remote host"],
    ["Connection reset by 10.0.0.1 port 22\r\n", "connection reset"],
    ["ssh_dispatch_run_fatal: Connection to 10.0.0.1 port 22: message authentication code incorrect\r\n", "connection corrupted"],
  ]) assert.deepEqual(endedHow({ code: 255, stderr: `${curl}${said}` }), { kind: "lost", reason }, said)
  // Before it signed in nothing of HOST's command ran: all ssh said, a ProxyCommand's too, is the connection's.
  assert.deepEqual(endedHow({ code: 255, stderr: "ssh: connect to host box port 22: Connection refused\r\n", connected: false }), { kind: "unreachable", reason: "connection refused" })
  assert.deepEqual(endedHow({ code: 255, stderr: "nc: connectx to jump port 22 (tcp) failed: Connection refused\r\n", connected: false }), { kind: "unreachable", reason: "connection refused" })
})

test("a link that drops again soon after each reconnect waits longer each time, from its first drop, rather than a quarter of a second forever", async () => {
  const tries = []
  const lost = { connected: true, how: { kind: "lost", reason: "broken pipe" }, code: 255, signal: null }
  const back = { connected: true, how: { kind: "quit", reason: "exit 0" }, code: 0, signal: null }
  const result = await reconnecting(async () => {
    tries.push(Date.now())
    return tries.length < 3 ? lost : back
  }, { destination: "box", retry: true, dropLine: () => "", log: { ended: async () => {}, stopped: async () => {} } })
  assert.equal(result, back)
  const waited = tries.slice(1).map((at, index) => at - tries[index])
  assert.ok(waited[0] < 1500 && waited[1] >= 1900, `waited ${waited.join(", ")} ms`)
})

test("a lost connection is tried again a quarter of a second later: almost every drop connects again at its first try", async () => {
  const tries = []
  const logged = []
  const lost = { connected: true, how: { kind: "lost", reason: "broken pipe" }, code: 255, signal: null }
  const back = { connected: true, how: { kind: "quit", reason: "exit 0" }, code: 0, signal: null }
  const result = await reconnecting(async (again) => {
    tries.push(Date.now())
    return again ? back : lost
  }, { destination: "box", retry: true, dropLine: (reason, seconds) => `lost (${reason}), again in ${seconds}s\n`, log: { ended: async (ended, then) => { logged.push(then) }, stopped: async () => {} } })
  assert.equal(result, back)
  assert.deepEqual(logged, ["reconnect", "end"])
  const waited = tries[1] - tries[0]
  assert.ok(waited >= 240 && waited < 900, `waited ${waited} ms`)
})

test("the look at HOST says how long HOST has been up, whether sshd keeps a silent link, how many NurelCode UIs are attached and what ended links there in the last hour", () => {
  const head = ["user=ada", "uid=1000", "logind=yes", "linger=no", "kill=no", "tmux=1", "hosts=1", "oomsrc=journal"]
  const read = readDiagnosis([...head, "uptime=93784", "clientaliveinterval=", "clientalivecountmax=", "attaches=2", "linksrc=journal",
    "link: 2026-11-06T03:09:58+0000 box kernel: e1000e 0000:00:1f.6 eno1: NIC Link is Down",
    "link: 2026-11-06T03:10:02+0000 box sshd[812]: Timeout, client not responding from user ada 192.168.1.20 port 51234",
    "link: 2026-11-06T03:12:40+0000 box sshd-session[900]: Timeout, client not responding from user ada 192.168.1.20 port 51300",
    "link: 2026-11-06T03:40:00+0000 box sshd[901]: Read error from remote host 192.168.1.20 port 51400: Connection reset by peer"].join("\n"), "box")
  assert.equal(read.lines[1], "box: up 26h 3m · sshd sends no keepalives, so a silent link keeps its session, and its attach, until TCP gives up · 2 NurelCode UIs attached · "
    + "in the last hour: link down 1× (last 03:09), sshd gave up on a silent client 2× (last 03:12), connection reset 1× (last 03:40)")
  assert.deepEqual(Object.fromEntries(["uptime", "client-alive", "attaches", "link-down", "sshd-timeout", "reset"].map((name) => [name, read.fields[name]])),
    { uptime: "93784", "client-alive": "0", attaches: "2", "link-down": "1", "sshd-timeout": "2", reset: "1" })
  // sshd's keepalives as set; a quiet hour; a journal the user may not read; a HOST without /proc/uptime.
  const kept = readDiagnosis([...head, "clientaliveinterval=15", "clientalivecountmax=4", "attaches=1", "linksrc=journal"].join("\n"), "box")
  assert.equal(kept.lines[1], "box: sshd sends keepalives every 15 s, ending a session after 4 unanswered · 1 NurelCode UI attached · in the last hour: no link ended in sshd's or the kernel's log")
  assert.deepEqual([kept.fields.uptime, kept.fields["client-alive"], kept.fields["link-down"]], ["unknown", "15x4", "0"])
  const hidden = readDiagnosis([...head, "clientaliveinterval=0", "attaches=0", "linksrc="].join("\n"), "box")
  assert.equal(hidden.lines[1], "box: sshd sends no keepalives, so a silent link keeps its session, and its attach, until TCP gives up · no NurelCode UI attached · what ended links in the last hour: unknown (no permission to read sshd's and the kernel's log)")
  assert.equal(hidden.fields["sshd-timeout"], "unknown")
})
