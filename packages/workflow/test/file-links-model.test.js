import { test } from "node:test"
import assert from "node:assert/strict"
import { linkElsewhere, linkOpened, linkPanel, linkShareQuestion, scpCommand } from "../src/ui/file-links-model.js"
import { sshTarget } from "../src/ui/services-model.js"

const at = new Date(2026, 9, 29, 14, 32).getTime()
const download = { token: "t", kind: "download", relative: "docs/notes.txt", folder: false, name: "notes.txt", expires: at, href: "/get/TOKEN/notes.txt" }
const folder = { ...download, relative: "src", folder: true, name: "src.tar.gz", href: "/get/TOKEN/src.tar.gz" }
const manage = { token: "u", kind: "manage", relative: "src", folder: true, expires: at, href: "/m/TOKEN/" }
const ssh = sshTarget({ SSH_CONNECTION: "10.0.0.5 50000 10.0.0.9 22" }, "ana")
const keys = (panel) => panel.ways.map((way) => `${way[0]} ${way[2]}`)

test("a marked download never offers an scp fallback for the whole project", () => {
  const link = { ...folder, count: 3, relative: "", name: "selection.zip", href: "/get/TOKEN/selection.zip" }
  const panel = linkPanel({ link, port: 41234, ssh, absolute: "/home/ana/app" })
  assert.equal(panel.title, "Download selection.zip")
  assert.match(panel.intro, /3 selected items/)
  assert.equal(panel.texts.scp, undefined)
  assert.ok(!keys(panel).includes("s scp"))
})

test("over SSH with the Mac companion the panel opens the link on the Mac and offers the forward and scp", () => {
  const panel = linkPanel({ link: download, port: 41234, ssh, mac: true, browser: false, lan: "10.0.0.9", absolute: "/home/ana/app/docs/notes.txt", limit: 200 * 1024 * 1024 })
  assert.equal(panel.title, "Download docs/notes.txt")
  assert.match(panel.intro, /^A private link for 15 minutes, until 14:32, to docs\/notes\.txt alone\. Open it in a browser on any machine \(a Mac, Windows, Linux, a phone\): it lands in that browser's downloads folder\.$/)
  assert.deepEqual(keys(panel), ["o open-mac", "c copy", "f forward", "n share", "s scp", "x revoke"])
  assert.match(panel.ways[3][1], /share it on your network \(10\.0\.0\.9\), after asking/)
  assert.deepEqual(panel.items, [{ label: "link", text: "http://localhost:41234/get/TOKEN/notes.txt" },
    { label: "forward it first, on your own machine (then open the link there)", text: "ssh -L 41234:localhost:41234 ana@10.0.0.9" },
    { label: "or copy it with scp, on your own machine", text: "scp ana@10.0.0.9:/home/ana/app/docs/notes.txt ." }])
  assert.deepEqual(panel.texts, { copy: "http://localhost:41234/get/TOKEN/notes.txt", forward: "ssh -L 41234:localhost:41234 ana@10.0.0.9", scp: "scp ana@10.0.0.9:/home/ana/app/docs/notes.txt ." })
  assert.match(panel.footer, /works until 14:32 \(x revokes it\)/)
})

test("on this machine the browser here opens it; shared, the network link is copied and the firewall named", () => {
  const panel = linkPanel({ link: folder, port: 41234, shared: { host: "192.168.1.20", port: 41234 }, browser: true, lan: "192.168.1.20", absolute: "/Users/ana/app/src",
    firewall: { system: "macos", blocks: "apps" }, limit: 200 * 1024 * 1024 })
  assert.equal(panel.title, "Download src/ as src.tar.gz")
  assert.match(panel.intro, /to src\/ alone, packed as src\.tar\.gz without \.git, \.nurel, the runtime's own folder and files that may hold credentials/)
  assert.deepEqual(keys(panel), ["o open-here", "c copy", "n unshare", "x revoke"])
  assert.equal(panel.ways[1][1], "copy the link on your network")
  assert.deepEqual(panel.items.map((item) => item.label), ["link on this machine", "link on your network", "firewall"])
  assert.equal(panel.items[1].text, "http://192.168.1.20:41234/get/TOKEN/src.tar.gz")
  assert.match(panel.items[2].text, /firewall is on/)
  assert.equal(panel.texts.copy, "http://192.168.1.20:41234/get/TOKEN/src.tar.gz")
  assert.equal(panel.texts.scp, undefined)
  // Without a browser here or a network address, copying is the way.
  assert.deepEqual(keys(linkPanel({ link: download, port: 1, browser: false, absolute: "/x", limit: 1 })), ["c copy", "x revoke"])
})

test("a manager link's panel says what its page does with the folder and offers no scp", () => {
  const panel = linkPanel({ link: manage, port: 41234, ssh, mac: false, lan: "10.0.0.9", absolute: "/home/ana/app/src", limit: 200 * 1024 * 1024 })
  assert.equal(panel.title, "Manage src/ in a browser")
  assert.match(panel.intro, /^A private page for src\/ and the folders below it, in a browser on any machine \(a Mac, Windows, Linux, a phone\): upload files and whole folders \(Upload files, or drop or paste them, up to 200 MB a file\), download, rename, move, make folders and delete to NurelCode's trash with undo\./)
  assert.match(panel.intro, /Nothing is overwritten, and Files here shows each change\. It works until 15 minutes after its last use \(now until 14:32, at most 8 hours\)\.$/)
  assert.deepEqual(keys(panel), ["c copy", "f forward", "n share", "l limit", "x revoke"])
  assert.equal(panel.items[0].text, "http://localhost:41234/m/TOKEN/")
  assert.match(panel.footer, /works while it is used \(x revokes it\)/)
  assert.equal(linkPanel({ link: { ...manage, relative: "" }, port: 1, absolute: "/x", limit: 1 }).title, "Manage the project folder in a browser")
})

test("^u opens a manager page at once where a browser can take it, and otherwise says exactly how to reach it", () => {
  const limit = 200 * 1024 * 1024
  // Over SSH with the Mac companion: in the Mac's browser, its port forwarded.
  const mac = linkPanel({ link: manage, port: 41234, ssh, mac: true, absolute: "/home/ana/app/src", limit })
  assert.equal(mac.start, "open-mac")
  assert.equal(mac.opening, "Opening the file manager for src/ in your Mac's browser…")
  assert.equal(mac.reach, undefined)
  assert.deepEqual(keys(mac), ["o open-mac", "c copy", "f forward", "l limit", "x revoke"], "o opens it again")
  // On this machine: in its own browser.
  const here = linkPanel({ link: { ...manage, relative: "" }, port: 41234, browser: true, absolute: "/Users/ana/app", limit })
  assert.equal(here.start, "open-here")
  assert.equal(here.opening, "Opening the file manager for the project folder in this machine's browser…")
  // Over SSH without the companion: the forward, then the link, and how to make ^u open it on the Mac.
  const plain = linkPanel({ link: manage, port: 41234, ssh, mac: false, absolute: "/home/ana/app/src", limit })
  assert.equal(plain.start, undefined)
  assert.equal(plain.reach, "To open it from your own machine, run the ssh -L command below there (f copies it), then open the link there (c copies it). With the Mac companion (on your Mac, once: nurelcode companion install 10.0.0.9), ^u opens it on your Mac.")
  assert.ok(plain.items.some((item) => item.text === "ssh -L 41234:localhost:41234 ana@10.0.0.9"), "the forward command the notice names is shown")
  // Shared on the network, its link there; with no browser at all, the link to copy.
  assert.equal(linkPanel({ link: manage, port: 1, shared: { host: "192.168.1.20", port: 1 }, absolute: "/x", limit }).reach, "Open the link on your network in a browser there (c copies it).")
  assert.equal(linkPanel({ link: manage, port: 1, absolute: "/x", limit }).reach, "Open the link below in a browser on this machine (c copies it).")
  // A download link never opens by itself: o downloads it where the user chooses.
  const downloadPanel = linkPanel({ link: download, port: 41234, ssh, mac: true, absolute: "/x", limit })
  assert.deepEqual([downloadPanel.start, downloadPanel.reach], [undefined, undefined])
})

test("once opened, the panel says where, and a manager's what its page does", () => {
  assert.equal(linkOpened(manage, { mac: true, url: "http://localhost:41300/m/TOKEN/" }), "Opened the file manager for src/ in your Mac's browser at http://localhost:41300/m/TOKEN/: upload, download, rename and move files there.")
  assert.equal(linkOpened({ ...manage, relative: "" }, { mac: false }), "Opened the file manager for the project folder in this machine's browser: upload, download, rename and move files there.")
  assert.equal(linkOpened(download, { mac: true, url: "http://localhost:41300/get/TOKEN/notes.txt" }), "Opened the link to docs/notes.txt in your Mac's browser at http://localhost:41300/get/TOKEN/notes.txt: it lands in your Mac's Downloads folder")
  assert.equal(linkOpened(download, { mac: false }), "Opened the link to docs/notes.txt in this machine's browser")
})

test("scp commands quote paths for the shell and name the host as ssh reaches it", () => {
  assert.equal(scpCommand(ssh, "/home/ana/my app/it's.txt"), "scp ana@10.0.0.9:'/home/ana/my app/it'\\''s.txt' .")
  assert.equal(scpCommand(ssh, "/home/ana/app/src", { folder: true }), "scp -r ana@10.0.0.9:/home/ana/app/src .")
  assert.equal(scpCommand({ user: "ana", host: "fe80::1", port: 2222 }, "/srv/a"), "scp -P 2222 ana@[fe80::1]:/srv/a .")
  assert.equal(scpCommand(sshTarget({ NURELCODE_SSH_HOST: "gpu-box" }, "ana"), "/srv/a"), "scp gpu-box:/srv/a .")
  assert.equal(scpCommand(undefined, "/srv/a", { into: true }), "scp FILE SERVER:/srv/a/")
})

test("a panel attached to a runtime elsewhere says why and offers scp alone", () => {
  const panel = linkElsewhere({ kind: "download", relative: "notes.txt", folder: false, absolute: "/srv/app/notes.txt", reason: "The project's files are on the server this NurelCode is attached to, not on this machine." })
  assert.equal(panel.title, "Download notes.txt")
  assert.match(panel.intro, /not on this machine\. A link made here could not serve it: run nurelcode on the machine that holds the project \(ssh there, best in tmux\) and press \^d in its Files panel/)
  assert.deepEqual(keys(panel), ["c scp"])
  assert.deepEqual(panel.items, [{ label: "scp, on your own machine (SERVER is how you reach that machine)", text: "scp SERVER:/srv/app/notes.txt ." }])
  const into = linkElsewhere({ kind: "manage", relative: "src", folder: true, absolute: "/srv/app/src", reason: "Elsewhere.", server: "build-box" })
  assert.equal(into.title, "Manage src/ in a browser")
  assert.match(into.intro, /press \^u in its Files panel, which opens a page to upload and download there in your browser, or copy files there with scp from your own machine\..*The Files panel here still makes folders, renames, moves, duplicates and deletes there/)
  assert.deepEqual(into.items, [{ label: "scp, on your own machine; FILE is what to upload", text: "scp FILE build-box:/srv/app/src/" }])
})

test("the share question names the address and that the gallery stays behind its own token", () => {
  const question = linkShareQuestion("192.168.1.20", 41234)
  assert.equal(question.title, "Share NurelCode's links on your network?")
  assert.match(question.message, /http:\/\/192\.168\.1\.20:41234 \(or another free port\)/)
  assert.match(question.message, /behind its own token/)
  assert.match(question.message, /can upload, rename, move and delete files/, "it says the share takes changes")
  assert.match(question.message, /n again stops it/)
})
