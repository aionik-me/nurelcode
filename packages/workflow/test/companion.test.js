import { test } from "node:test"
import assert from "node:assert/strict"
import net from "node:net"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { duplexPair } from "node:stream"
import { existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { companionHealth, companionLink, macPaths, peer, saveFromMac } from "../src/companion.js"
import { clipboardData, fakeForwards, fakeProvider, macProvider, serveCompanion } from "../src/companion-server.js"
import { COMPANION_FOLDER_SCRIPT, parsedListing, remoteScript, rideFailed, splitSsh, sshForwards, sshParts, terminalOption } from "../src/companion-ssh.js"
import { copyText } from "../src/engine/ui.js"
import { removeLast } from "./fixtures/remove-last.js"
import { freePort } from "../src/serve-checkout.js"

// A 1x1 PNG.
const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c636060606000000005000162a4c8a50000000049454e44ae426082", "hex")
const entry = fileURLToPath(new URL("../src/entry.js", import.meta.url))

// A folder standing in for the Mac (src/companion-server.js fakeProvider), a companion serving it on
// a socket in a companion folder, and what the stand-in recorded.
async function standIn(t, options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "nurel-companion-"))
  removeLast(t, root)
  const mac = path.join(root, "mac")
  const folder = path.join(root, "companion")
  await mkdir(mac)
  await mkdir(folder, { mode: 0o700 })
  if (options.clipboard) await writeFile(path.join(mac, options.clipboard[0]), options.clipboard[1])
  // The user has just pressed a key in the terminal.
  await writeFile(path.join(mac, "typed"), "")
  const server = await serveCompanion({ socket: path.join(folder, "mac.sock"), provider: options.provider ?? fakeProvider(mac), limit: options.limit,
    forwards: options.forwards ? fakeForwards(mac) : undefined, lock: options.lock })
  t.after(() => server.close())
  const calls = async () => (await readFile(path.join(mac, "calls.jsonl"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line))
  return { root, mac, folder, server, calls }
}

const connect = (file) => new Promise((resolve, reject) => {
  const socket = net.connect(file)
  socket.once("connect", () => resolve(socket))
  socket.once("error", reject)
})

const until = async (condition, label, ms = 5000) => {
  const end = Date.now() + ms
  while (!await condition()) {
    if (Date.now() > end) throw new Error(`timed out: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

test("the protocol: hello lists what each kind of client may ask, requests are answered by id, a newer version or no hello is refused", async (t) => {
  const stand = await standIn(t)
  const client = peer(await connect(path.join(stand.folder, "mac.sock")))
  t.after(() => client.close())
  await assert.rejects(client.request("clipboard.read", {}), /hello first/)
  const hello = await client.request("hello", { role: "session", host: "box", project: "/w", pid: 7 })
  assert.equal(hello.platform, process.platform)
  assert.deepEqual(hello.ops, ["clipboard.read", "clipboard.write", "open.image", "open.url", "file.read", "session.focus"], "no service.open without an ssh connection to forward through")
  await assert.rejects(client.request("hello", { role: "session" }), /already/)
  await assert.rejects(client.request("sessions", {}), /sessions is not offered/, "a session cannot list or send to the others")
  const replies = await Promise.all([client.request("clipboard.read", {}), client.request("clipboard.write", { text: "one" })])
  assert.deepEqual(replies.map((reply) => reply.ok), [true, true], "two requests at once, each with its own reply")
  const sender = peer(await connect(path.join(stand.folder, "mac.sock")))
  t.after(() => sender.close())
  assert.deepEqual((await sender.request("hello", { role: "send" })).ops, ["sessions", "send"])
  assert.deepEqual((await sender.request("sessions", {})).sessions.map((session) => [session.host, session.project, session.pid]), [["box", "/w", 7]])
  const raw = await connect(path.join(stand.folder, "mac.sock"))
  t.after(() => raw.destroy())
  raw.write(`${JSON.stringify({ v: 2, id: 1, op: "hello", role: "session" })}\n`)
  const [line] = await once(raw, "data")
  assert.match(JSON.parse(line).error, /protocol 2 is not 1: update NurelCode on both machines/)
})

test("one write of thousands of lines is read line by line, and a flood of requests or unread replies ends that connection alone", async (t) => {
  // One 64 KB read of notices, as a Linux socket hands it over at once: a call per line would pass the stack's depth.
  const [ours, theirs] = duplexPair()
  t.after(() => theirs.destroy())
  const answered = peer(ours, { onRequest: async (message) => ({ op: message.op }) })
  t.after(() => answered.close())
  theirs.write(`${"{}\n".repeat(21845)}${JSON.stringify({ v: 1, id: 1, op: "hello" })}\n`)
  const [line] = await once(theirs, "data")
  assert.equal(JSON.parse(line).re, 1, "it still answers after the burst")
  const stand = await standIn(t)
  // Requests far past what one connection may have unanswered at once: the connection ends.
  const flood = await connect(path.join(stand.folder, "mac.sock"))
  t.after(() => flood.destroy())
  flood.write(`${JSON.stringify({ v: 1, id: 0, op: "hello", role: "session" })}\n`)
  flood.write(Array.from({ length: 2000 }, (_, index) => `${JSON.stringify({ v: 1, id: index + 1, op: "clipboard.write", text: "x" })}\n`).join(""))
  // The companion ends it while this side still writes: the write fails, the connection closes.
  await new Promise((resolve) => flood.on("error", () => {}).once("close", resolve))
  const again = companionLink({ directory: stand.folder })
  t.after(() => again.close())
  assert.ok(await again.start(), "the companion still serves new connections")
})

test("NurelCode finds the newest live companion, removes a stale socket, keeps one connection, and fails at once when there is none", async (t) => {
  const stand = await standIn(t, { clipboard: ["clipboard.png", PNG] })
  // A long wait for a socket to answer: a link that waited on one where none answers would take it.
  const timeout = 20000
  const empty = companionLink({ directory: path.join(stand.root, "nothing"), timeout })
  const started = Date.now()
  await assert.rejects(empty.request("clipboard.write", { text: "x" }), /no Mac companion is connected/)
  assert.ok(Date.now() - started < timeout / 2, `no companion: no wait (${Date.now() - started} ms)`)
  // A socket an ended connection left behind, newer than the live one: nothing listens on it.
  const stale = path.join(stand.folder, "stale.sock")
  const holder = spawn(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(stale)}, () => console.log("up"))`], { stdio: ["ignore", "pipe", "inherit"] })
  await once(holder.stdout, "data")
  holder.kill("SIGKILL")
  await once(holder, "exit")
  assert.ok(existsSync(stale))
  const changes = []
  const link = companionLink({ directory: stand.folder, hello: () => ({ host: "box", project: "/w", pid: 9 }), onChange: (info) => changes.push(info), timeout })
  t.after(() => link.close())
  const info = await link.start()
  assert.equal(info.file, path.join(stand.folder, "mac.sock"))
  // Removed as the search refused it, without waiting for the file system to finish.
  await until(() => !existsSync(stale), "the stale socket is removed")
  const image = await link.request("clipboard.read", {})
  assert.deepEqual([image.type, Buffer.from(image.png, "base64").equals(PNG)], ["image", true])
  await link.request("clipboard.write", { text: "again" })
  assert.equal(stand.server.sessions().length, 1, "one connection for every request")
  await assert.rejects(link.request("service.open", { port: 3000 }), /does not offer service.open/)
  await stand.server.close()
  await until(() => changes.at(-1) === undefined, "the closed companion is noticed")
  const after = Date.now()
  await assert.rejects(link.request("clipboard.write", { text: "x" }), /no Mac companion is connected/)
  assert.ok(Date.now() - after < timeout / 2, `a dead socket fails fast, not at the ${timeout} ms wait for an answer (${Date.now() - after} ms)`)
  // A reconnect forwards a socket of a new name: found as it appears, before anything asks.
  const again = await serveCompanion({ socket: path.join(stand.folder, "reconnected.sock"), provider: fakeProvider(stand.mac) })
  t.after(() => again.close())
  await until(() => link.info()?.file === path.join(stand.folder, "reconnected.sock"), "the new connection is found by itself")
  assert.equal((await link.request("clipboard.read", {})).type, "image")
})

test("doctor says whether a Mac companion is connected, and how to connect one", () => {
  assert.match(companionHealth({ host: "mac.local", version: "1.0" }, {}, "linux"), /^Mac companion: connected to mac\.local \(NurelCode 1\.0\)/)
  assert.match(companionHealth(undefined, { SSH_CONNECTION: "a 1 b 22" }, "linux"), /not connected; on your Mac run nurelcode companion install HOST once, then plain ssh copies/)
  assert.match(companionHealth(undefined, {}, "darwin"), /nurelcode companion install HOST lets plain ssh carry it/)
  assert.equal(companionHealth(undefined, {}, "linux"), "")
})

test("a copy goes to the Mac's clipboard when a companion takes it, and to the terminal as before when none does", async (t) => {
  const stand = await standIn(t)
  const link = companionLink({ directory: stand.folder })
  t.after(() => link.close())
  await link.start()
  const written = []
  const options = { env: { SSH_CONNECTION: "10.0.0.2 5000 10.0.0.1 22", PATH: "" }, write: (sequence) => written.push(sequence), platform: "linux" }
  assert.deepEqual(await copyText("/w/shot.png", { ...options, mac: link }), { via: "mac", confirmed: true, tmux: false, passthrough: false })
  assert.equal(await readFile(path.join(stand.mac, "copied.txt"), "utf8"), "/w/shot.png")
  assert.deepEqual(written, [], "nothing else is written")
  await stand.server.close()
  const result = await copyText("/w/shot.png", { ...options, mac: link })
  assert.equal(result.via, "terminal")
  assert.deepEqual(written, [`\x1b]52;c;${Buffer.from("/w/shot.png").toString("base64")}\x1b\\`], "the OSC 52 it always sent")
})

test("pictures open in Preview, only web pages open in the browser, files come only from the stand-in's folder, and a message over the limit ends that connection alone", async (t) => {
  const stand = await standIn(t, { limit: 4096 })
  const link = companionLink({ directory: stand.folder })
  t.after(() => link.close())
  await link.start()
  const opened = await link.request("open.image", { name: "view 1.png", data: PNG.toString("base64") })
  assert.equal(path.basename(opened.file), "view-1.png", "under its own name, Preview's title")
  assert.ok((await readFile(opened.file)).equals(PNG))
  assert.deepEqual((await stand.calls()).map((call) => [call.op, call.file, call.size]), [["open.image", opened.file, PNG.length]])
  await assert.rejects(link.request("open.image", { name: "x.png", data: Buffer.from("#!/bin/sh").toString("base64") }), /takes a PNG, JPEG, GIF or WebP picture/)
  await assert.rejects(link.request("open.url", { url: "file:///etc/passwd" }), /only http and https/)
  await assert.rejects(link.request("file.read", { path: "/../../etc/hosts" }), /outside hidden folders/)
  await mkdir(path.join(stand.mac, "files", "Users", "me"), { recursive: true })
  await writeFile(path.join(stand.mac, "files", "Users", "me", "a b.txt"), "dropped")
  await writeFile(path.join(stand.mac, "offered.txt"), "/Users/me/a b.txt\n")
  const read = await link.request("file.read", { path: "/Users/me/a b.txt" })
  assert.deepEqual([read.name, Buffer.from(read.data, "base64").toString()], ["a b.txt", "dropped"])
  const big = Buffer.alloc(8192, 1)
  await assert.rejects(link.request("open.image", { name: "big.png", data: big.toString("base64") }), /closed/)
  const again = companionLink({ directory: stand.folder })
  t.after(() => again.close())
  assert.ok(await again.start(), "the companion still serves new connections")
})

test("the remote machine gets what the user does and no more: pictures from the clipboard, dropped documents told in a notification, about 20 a minute", async (t) => {
  const secret = await standIn(t, { provider: { ...fakeProvider("/nonexistent"), readClipboard: async () => ({ type: "text", text: "hunter2" }), typedAt: async () => Date.now() } })
  const quiet = companionLink({ directory: secret.folder })
  t.after(() => quiet.close())
  await quiet.start()
  assert.deepEqual(await quiet.request("clipboard.read", {}).then(({ v, re, ...reply }) => reply), { ok: true, type: "empty" }, "text on the clipboard never leaves the Mac")
  const stand = await standIn(t)
  const link = companionLink({ directory: stand.folder, hello: () => ({ host: "-e do shell script \"x\"" }) })
  t.after(() => link.close())
  await link.start()
  assert.equal((await link.request("clipboard.read", {})).type, "empty", "no picture: nothing")
  const desktop = path.join(stand.mac, "files", "Users", "me", "Desktop")
  await mkdir(path.join(stand.mac, "files", "Users", "me", "Library"), { recursive: true })
  await mkdir(desktop, { recursive: true })
  await writeFile(path.join(desktop, "shot.png"), PNG)
  await writeFile(path.join(desktop, "fake.png"), "not a picture")
  await writeFile(path.join(desktop, "deploy.key"), "-----BEGIN")
  await writeFile(path.join(stand.mac, "files", "Users", "me", "Library", "notes.txt"), "app data")
  await writeFile(path.join(stand.mac, "offered.txt"), ["shot.png", "fake.png", "deploy.key"].map((name) => `/Users/me/Desktop/${name}\n`).join(""))
  assert.equal((await link.request("file.read", { path: "/Users/me/Desktop/shot.png" })).name, "shot.png")
  await assert.rejects(link.request("file.read", { path: "/Users/me/Desktop/deploy.key" }), /only pictures, PDFs and text documents/)
  await assert.rejects(link.request("file.read", { path: "/Users/me/Desktop/fake.png" }), /does not hold what its name says/)
  await assert.rejects(link.request("file.read", { path: "/Users/me/Library/notes.txt" }), /~\/Library/)
  await assert.rejects(link.request("file.read", { path: "/Users/me/.ssh/id.txt" }), /hidden folders/)
  const notes = (await stand.calls()).filter((call) => call.op === "notify")
  assert.deepEqual(notes.map((call) => call.text), ["edoshellscriptx fetched Desktop/shot.png"], "one notification per file sent, never starting with a dash")
  // 20 a minute: shot.png and fake.png counted above, the refused names not.
  await Promise.all(Array.from({ length: 18 }, () => link.request("file.read", { path: "/Users/me/Desktop/shot.png" })))
  await assert.rejects(link.request("file.read", { path: "/Users/me/Desktop/shot.png" }), /more than 20 files fetched a minute/)
  await Promise.all(Array.from({ length: 19 }, () => link.request("clipboard.read", {})))
  await assert.rejects(link.request("clipboard.read", {}), /more than 20 clipboard reads a minute/)
  await assert.rejects(link.request("clipboard.write", { text: "x".repeat(1024 * 1024 + 1) }), /text up to 1 MB/)
  await assert.rejects(link.request("open.image", { name: "x.png", data: Buffer.from("GIF7").toString("base64") }), /takes a PNG, JPEG, GIF or WebP picture/)
})

test("what a process on the remote machine cannot take without the user: a file not just dropped, the clipboard without a key press, a flood of copies or pictures, the Mac's companion of nurelcode remote", async (t) => {
  const stand = await standIn(t, { clipboard: ["clipboard.png", PNG] })
  const link = companionLink({ directory: stand.folder, hello: () => ({ host: "box" }) })
  t.after(() => link.close())
  await link.start()
  const desktop = path.join(stand.mac, "files", "Users", "me", "Desktop")
  await mkdir(desktop, { recursive: true })
  await writeFile(path.join(desktop, "shot.png"), PNG)
  await writeFile(path.join(desktop, "notes.txt"), "private")
  await writeFile(path.join(stand.mac, "offered.txt"), "/Users/me/Desktop/shot.png\n")
  await assert.rejects(link.request("file.read", { path: "/Users/me/Desktop/notes.txt" }), /only as you drop or paste it into your terminal: not notes.txt/, "a file the user never dragged or copied")
  assert.equal((await link.request("file.read", { path: "/Users/me/Desktop/shot.png" })).name, "shot.png", "the one just dropped")
  // No key press in the terminal for a minute: nothing that needs one.
  const idle = new Date(Date.now() - 60000)
  await utimes(path.join(stand.mac, "typed"), idle, idle)
  await assert.rejects(link.request("file.read", { path: "/Users/me/Desktop/shot.png" }), /only as you drop or paste it/)
  await assert.rejects(link.request("clipboard.read", {}), /only right after a key press in your terminal/)
  await writeFile(path.join(stand.mac, "typed"), "")
  assert.equal((await link.request("clipboard.read", {})).type, "image")
  assert.equal((await link.request("clipboard.read", {})).type, "image")
  await link.request("clipboard.write", { text: "one" })
  await link.request("clipboard.write", { text: "two" })
  const notes = (await stand.calls()).filter((call) => call.op === "notify").map((call) => call.text)
  assert.deepEqual(notes, ["box fetched Desktop/shot.png", "box pasted the picture on your clipboard", "box copied to your clipboard"], "a picture sent and a copy are told, once a burst")
  await Promise.all(Array.from({ length: 58 }, () => link.request("clipboard.write", { text: "x" })))
  await assert.rejects(link.request("clipboard.write", { text: "x" }), /more than 60 clipboard writes a minute/)
  await Promise.all(Array.from({ length: 20 }, () => link.request("open.image", { name: "x.png", data: PNG.toString("base64") })))
  await assert.rejects(link.request("open.image", { name: "x.png", data: PNG.toString("base64") }), /more than 20 pictures opened a minute/)
  // Requests at once never pass the limit of forwards together.
  const services = await standIn(t, { forwards: true })
  const opener = companionLink({ directory: services.folder })
  t.after(() => opener.close())
  await opener.start()
  const base = 41000 + Math.floor(Math.random() * 10000)
  const opened = await Promise.allSettled(Array.from({ length: 15 }, (_, index) => opener.request("service.open", { port: base + index, host: "127.0.0.1" })))
  assert.deepEqual([opened.filter((item) => item.status === "fulfilled").length, opened.filter((item) => item.status === "rejected").length], [10, 5])
  // nurelcode remote's companion answers only the UI it handed its token to; a probe only looks.
  const lock = { token: "per-connection-secret", required: true }
  const locked = await standIn(t, { lock })
  const stranger = companionLink({ directory: locked.folder, env: {} })
  t.after(() => stranger.close())
  assert.equal(await stranger.start(), undefined, "a process that only found the socket gets nothing")
  await assert.rejects(stranger.request("clipboard.read", {}), /no Mac companion answers this NurelCode: .*token is missing or wrong/)
  const sender = peer(await connect(path.join(locked.folder, "mac.sock")))
  t.after(() => sender.close())
  await assert.rejects(sender.request("hello", { role: "send" }), /token/, "nor may it send files to the sessions")
  assert.deepEqual((await sender.request("hello", { role: "probe" })).ops, [])
  const env = { NURELCODE_COMPANION_TOKEN: lock.token }
  const ui = companionLink({ directory: locked.folder, env })
  t.after(() => ui.close())
  assert.ok(await ui.start(), "the UI nurelcode remote started is answered")
  assert.equal(env.NURELCODE_COMPANION_TOKEN, undefined, "and nothing it starts inherits the token")
  // A HOST too old to take the token: nurelcode remote lets its UI in without one.
  lock.required = false
  const older = companionLink({ directory: locked.folder, env: {} })
  t.after(() => older.close())
  assert.ok(await older.start())
})

test("pages open on the Mac only for services forwarded to its loopback address, at most 10 at once", async (t) => {
  const stand = await standIn(t, { forwards: true })
  const link = companionLink({ directory: stand.folder })
  t.after(() => link.close())
  await link.start()
  await assert.rejects(link.request("open.url", { url: "https://example.com/" }), /only pages of services NurelCode opened/)
  await assert.rejects(link.request("open.url", { url: "http://localhost:631/" }), /only pages of services NurelCode opened/, "a Mac's own local service is not the remote's to open")
  await assert.rejects(link.request("service.open", { port: 22, host: "10.0.0.5" }), /only services on that machine's loopback address/)
  const base = 41000 + Math.floor(Math.random() * 10000)
  const opened = await Promise.all(Array.from({ length: 10 }, (_, index) => link.request("service.open", { port: base + index, host: "127.0.0.1", path: "/" })))
  assert.deepEqual(opened.map((reply) => reply.url), Array.from({ length: 10 }, (_, index) => `http://127.0.0.1:${base + index}/`))
  await assert.rejects(link.request("service.open", { port: base + 10, host: "localhost" }), /10 services are open on your Mac already/)
  assert.equal((await link.request("service.open", { port: base, host: "127.0.0.1", path: "/again" })).url, `http://127.0.0.1:${base}/again`, "one open already is opened again")
  await link.request("open.url", { url: `http://localhost:${base + 1}/other` })
  await link.request("service.close", { port: base + 1 })
  await assert.rejects(link.request("open.url", { url: `http://localhost:${base + 1}/other` }), /only pages of services NurelCode opened/, "a closed forward's page no longer opens")
  assert.equal((await link.request("service.open", { port: base + 10, host: "localhost" })).port, base + 10, "a closed one makes room")
})

test("a forward still opening when its session disconnects is cancelled, opens no page and holds no place", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "nurel-companion-race-"))
  removeLast(t, root)
  const mac = path.join(root, "mac")
  await mkdir(mac)
  const gate = Promise.withResolvers()
  const asked = []
  const forwards = {
    open: async (session, target) => { asked.push(["open", target.port]); return target.port === 1 ? gate.promise : target.port },
    close: async (session, port) => { asked.push(["close", port]) },
    closeAll: async () => { asked.push(["closeAll"]) },
  }
  const server = await serveCompanion({ socket: path.join(root, "mac.sock"), provider: fakeProvider(mac), forwards })
  t.after(() => server.close())
  const leaving = peer(await connect(path.join(root, "mac.sock")))
  await leaving.request("hello", { role: "session", host: "box" })
  const pending = leaving.request("service.open", { port: 1, host: "127.0.0.1" }).catch((error) => error)
  await until(() => asked.length, "the forward was asked for")
  leaving.close()
  await pending
  await until(() => asked.some((call) => call[0] === "closeAll"), "the session's forwards were closed")
  gate.resolve(1)
  await until(() => asked.some((call) => call[0] === "close" && call[1] === 1), "the late forward was cancelled")
  const calls = (await readFile(path.join(mac, "calls.jsonl"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line))
  assert.deepEqual(calls.filter((call) => call.op === "open.url"), [], "no page opened for a session that is gone")
  const next = peer(await connect(path.join(root, "mac.sock")))
  t.after(() => next.close())
  await next.request("hello", { role: "session", host: "box" })
  const opened = await Promise.all(Array.from({ length: 10 }, (_, index) => next.request("service.open", { port: 2000 + index, host: "127.0.0.1" })))
  assert.equal(opened.length, 10, "the gone session's forward took no place")
  assert.equal(opened[0].url, "http://127.0.0.1:2000/", "a page opens at the loopback address the forward binds, never localhost, which may be the Mac's own ::1")
})

test("pages of a service open again only a few times a minute", async (t) => {
  const stand = await standIn(t, { forwards: true })
  const link = companionLink({ directory: stand.folder })
  t.after(() => link.close())
  await link.start()
  const port = 41000 + Math.floor(Math.random() * 10000)
  for (let index = 0; index < 20; index++) await link.request("service.open", { port, host: "127.0.0.1" })
  await assert.rejects(link.request("service.open", { port, host: "127.0.0.1" }), /more than 20 service pages opened a minute/)
  await assert.rejects(link.request("open.url", { url: `http://localhost:${port}/` }), /more than 20 service pages opened a minute/)
})

test("ssh forwards: one cancelled while ssh opens it is cancelled with ssh once it opens", async () => {
  const gate = Promise.withResolvers()
  const calls = []
  const forwards = sshForwards(async (args) => {
    calls.push(args.join(" "))
    if (args.includes("forward")) await gate.promise
    return { code: 0, stdout: "", stderr: "" }
  })
  const port = 42000 + Math.floor(Math.random() * 10000)
  const opening = forwards.open("s1", { host: "127.0.0.1", port }).catch((error) => error)
  await until(() => calls.length, "ssh was asked to forward")
  await forwards.closeAll("s1")
  gate.resolve()
  assert.match((await opening).message, /closed before/)
  assert.deepEqual(calls, [`-O forward -L 127.0.0.1:${port}:127.0.0.1:${port}`, `-O cancel -L 127.0.0.1:${port}:127.0.0.1:${port}`])
  assert.equal(await forwards.open("s2", { host: "127.0.0.1", port }), port, "the port is free for the next")
})

test("files from the Mac: a picture is kept apart for the chat to attach, another file lands in the project's attachments under a free name", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "nurel-companion-save-"))
  removeLast(t, root)
  const pastes = path.join(root, "pastes")
  const picture = await saveFromMac({ name: "Screen Shot 1.png", bytes: PNG, workspace: root, pastes })
  assert.deepEqual([picture.attach, path.basename(picture.file), path.dirname(path.dirname(picture.file))], [true, "Screen-Shot-1.png", pastes])
  const first = await saveFromMac({ name: "../notes.txt", bytes: Buffer.from("one"), workspace: root, pastes })
  const second = await saveFromMac({ name: "notes.txt", bytes: Buffer.from("two"), workspace: root, pastes })
  assert.deepEqual([first.file, second.file, first.attach], [path.join(await realpath(root), ".nurel", "attachments", "notes.txt"), path.join(await realpath(root), ".nurel", "attachments", "notes-2.txt"), false])
  const filed = await saveFromMac({ name: "shot.png", bytes: PNG, workspace: root, project: true, pastes })
  assert.deepEqual([path.basename(filed.file), filed.attach], ["shot.png", true], "without a chat prompt a picture is filed in the project too")
})

test("a paste is taken as dropped files only when it is nothing but Mac paths missing here", () => {
  const missing = () => false
  assert.deepEqual(macPaths("/Users/me/Desktop/Screen\\ Shot\\ 2026-10-21\\ at\\ 10.00.00.png ", missing), ["/Users/me/Desktop/Screen Shot 2026-10-21 at 10.00.00.png"])
  assert.deepEqual(macPaths("/Users/me/a.png /Volumes/Disk/b\\'s.pdf", missing), ["/Users/me/a.png", "/Volumes/Disk/b's.pdf"])
  assert.deepEqual(macPaths("file:///Users/me/c%20d.png", missing), ["/Users/me/c d.png"])
  assert.equal(macPaths("/Users/me/a.png", () => true), undefined, "a path that exists here is pasted as it is")
  assert.equal(macPaths("/home/me/a.png", missing), undefined, "not a Mac's")
  assert.equal(macPaths("look at /Users/me/a.png", missing), undefined, "text around it")
  assert.equal(macPaths("", missing), undefined)
  // macOS puts a narrow no-break space (U+202F) before AM/PM in a screenshot's name; it is no separator.
  assert.deepEqual(macPaths("/Users/me/Desktop/Screenshot\\ 2026-10-21\\ at\\ 10.00.00 AM.png", missing), ["/Users/me/Desktop/Screenshot 2026-10-21 at 10.00.00 AM.png"])
  assert.deepEqual(macPaths("'/Users/a/My file.png' \"/Users/a/Other one.pdf\"", missing), ["/Users/a/My file.png", "/Users/a/Other one.pdf"], "a quoted path is one word")
  assert.deepEqual(macPaths("'/Users/a/it'\\''s.png'", missing), ["/Users/a/it's.png"], "a shell's quoting of a quote inside")
  assert.deepEqual(macPaths("/Users/a/x.png\t/Users/a/y.png\n", missing), ["/Users/a/x.png", "/Users/a/y.png"])
})

test("a file from the Mac with a name in another script keeps its name and its extension", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "nurel-companion-name-"))
  removeLast(t, root)
  const pastes = path.join(root, "pastes")
  const picture = await saveFromMac({ name: "截图 2026.png", bytes: PNG, workspace: root, pastes })
  assert.deepEqual([path.basename(picture.file), picture.attach], ["截图-2026.png", true])
  const accented = await saveFromMac({ name: "café/../Ünïcode notes.txt", bytes: Buffer.from("x"), workspace: root, pastes })
  assert.equal(path.basename(accented.file), "Ünïcode-notes.txt")
  const marks = await saveFromMac({ name: "ठीक.pdf", bytes: Buffer.from("%PDF"), workspace: root, pastes })
  assert.equal(path.basename(marks.file), "ठीक.pdf", "combining marks belong to the name")
})

test("ssh's arguments split into its options, the destination and the remote command; what would take the connection away is refused", () => {
  assert.deepEqual(splitSsh(["-p", "2222", "-At", "-oServerAliveInterval=30", "-i", "key", "me@box", "tmux", "attach"]),
    { options: ["-p", "2222", "-At", "-oServerAliveInterval=30", "-i", "key"], destination: "me@box", command: ["tmux", "attach"] })
  assert.deepEqual(splitSsh(["-vp22", "box"]), { options: ["-vp22"], destination: "box", command: [] })
  assert.deepEqual(splitSsh(["-tt", "--", "box", "-x"]), { options: ["-tt"], destination: "box", command: ["-x"] })
  assert.equal(splitSsh(["-p", "22"]).destination, undefined)
  assert.throws(() => splitSsh(["-f", "box"]), /no -f/)
  assert.throws(() => splitSsh(["-S", "/tmp/x", "box"]), /no -M or -S/)
  assert.throws(() => splitSsh(["-p"]), /needs a value/)
  // A destination ssh would read as an option is no host.
  for (const args of [["--", "-oProxyCommand=sh -c id"], ["-tt", "--", "-x"], ["-"]]) assert.throws(() => splitSsh(args), /never starts with -/, args.join(" "))
})

test("nurelcode ssh reads options after HOST as OpenSSH does, so none of them gets past the refusals", () => {
  for (const [flag, refusal] of [["-f", /no -f/], ["-O", /no -O/], ["-S", /no -M or -S/], ["-M", /no -M or -S/], ["-W", /not -W/]])
    assert.throws(() => sshParts(["box", flag, ...flag === "-f" || flag === "-M" ? [] : ["x"]]), refusal, `ssh box ${flag}`)
  assert.throws(() => sshParts(["box", "-vf"]), /no -f/)
  assert.deepEqual(sshParts(["-p", "22", "box", "-v", "-o", "ServerAliveInterval=5", "tmux", "attach", "-f", "x"]),
    { options: ["-p", "22", "-v", "-o", "ServerAliveInterval=5"], destination: "box", command: ["tmux", "attach", "-f", "x"] }, "a command's own options are the command's")
  assert.deepEqual(sshParts(["box", "-v"]), { options: ["-v"], destination: "box", command: [] })
  assert.deepEqual(sshParts(["box", "--", "-f"]), { options: [], destination: "box", command: ["-f"] }, "after -- it is the command")
  assert.deepEqual(sshParts(["-tt", "--", "box", "-x"]), { options: ["-tt"], destination: "box", command: ["-x"] }, "-- before HOST ends the options for good")
  assert.deepEqual(sshParts(["box", "ls"]), { options: [], destination: "box", command: ["ls"] })
})

test("HOST's listing is its last line that is one, past a login script's lines, though one of them begins with a brace", () => {
  const listing = { v: 1, sessions: [], projects: [] }
  assert.deepEqual(parsedListing(`{ Welcome to box }\n${JSON.stringify(listing)}\n`), listing)
  assert.deepEqual(parsedListing(`${JSON.stringify(listing)}\n{ last login: today\n`), listing)
  assert.equal(parsedListing("{ Welcome to box }\nnurelcode: command failed\n"), undefined)
})

test("osascript's answer reads as a copied file or picture data; the real clipboard is read only when asked", async (t) => {
  assert.deepEqual(clipboardData("file:/Users/me/a b.png\n"), { type: "file", path: "/Users/me/a b.png" })
  const data = clipboardData(`«data PNGf${PNG.toString("hex").toUpperCase()}»\n`)
  assert.deepEqual([data.type, data.format, data.bytes.equals(PNG)], ["image", "PNGf", true])
  assert.equal(clipboardData("«data TIFF4D4D002A»").format, "TIFF")
  assert.equal(clipboardData(""), undefined)
  if (process.platform !== "darwin" || process.env.NURELCODE_TEST_REAL_CLIPBOARD !== "1") return t.skip("reads the real clipboard only with NURELCODE_TEST_REAL_CLIPBOARD=1 on a Mac")
  assert.ok(["image", "file", "text", "empty"].includes((await macProvider().readClipboard()).type))
})

test("the Mac's files are read only when they are the user's own, outside hidden folders and ~/Library", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "nurel-companion-home-"))
  removeLast(t, home)
  await mkdir(path.join(home, ".ssh"))
  await mkdir(path.join(home, "Library"))
  await mkdir(path.join(home, "Desktop"))
  await Promise.all([".ssh/id_ed25519", "Library/x.png", "Desktop/shot.png"].map((name) => writeFile(path.join(home, name), PNG)))
  await symlink(path.join(home, ".ssh", "id_ed25519"), path.join(home, "Desktop", "innocent.png"))
  const mac = macProvider({ home })
  assert.equal((await mac.readFile(path.join(home, "Desktop", "shot.png"))).name, "shot.png")
  await assert.rejects(mac.readFile(path.join(home, ".ssh", "id_ed25519")), /outside hidden folders/)
  await assert.rejects(mac.readFile(path.join(home, "Desktop", "innocent.png")), /outside hidden folders/, "a link is judged by where it leads")
  await assert.rejects(mac.readFile(path.join(home, "Library", "x.png")), /~\/Library/)
  await assert.rejects(mac.readFile("/etc/hosts"), /your own files/)
})

test("nurelcode ssh shares ssh's connection, forwards the companion once signed in, opens a port through it, and ends the companion with ssh", async (t) => {
  // Short: ssh's connection socket path must fit macOS's 104 bytes.
  const root = await mkdtemp("/tmp/nc-")
  removeLast(t, root)
  const [bin, remote, mac, home] = ["bin", "remote", "mac", "home"].map((name) => path.join(root, name))
  await Promise.all([bin, remote, mac, home].map((folder) => mkdir(folder, { mode: 0o700 })))
  await writeFile(path.join(mac, "clipboard.png"), PNG)
  await writeFile(path.join(mac, "typed"), "")
  const log = path.join(root, "ssh.jsonl")
  const end = path.join(root, "end")
  // A stand-in ssh: the session shares its connection (a socket at ControlPath) until the test ends
  // it; a command through it prints the remote companion folder; -O forward -R links the remote
  // socket to the companion's, as sshd's listener would reach it.
  await writeFile(path.join(bin, "ssh"), `#!${process.execPath}
const fs = require("fs"), net = require("net")
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n")
const master = args.find((arg, index) => args[index - 1] === "-o" && arg.startsWith("ControlPath=")).slice(12)
if (args.includes("ControlMaster=auto")) {
  const server = net.createServer().listen(master)
  // The test's folder gone (the test failed before it wrote end) ends it too, so nothing outlives the test.
  const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(end)}) || !fs.existsSync(${JSON.stringify(root)})) { clearInterval(timer); server.close(() => process.exit(0)) } }, 25)
} else if (args.includes("-O") && args.includes("-R")) {
  const [target, socket] = args[args.indexOf("-R") + 1].split(":")
  fs.symlinkSync(socket, target)
} else if (!args.includes("-O")) {
  console.log(${JSON.stringify(remote)})
}
`, { mode: 0o755 })
  // Its record of hints given, cut short (a full disk): the hint is given all the same, and the run ends well.
  await mkdir(path.join(home, ".local", "state", "nurelcode", "mac-companion"), { recursive: true, mode: 0o700 })
  await writeFile(path.join(home, ".local", "state", "nurelcode", "mac-companion", "hinted.json"), "{\"me@b")
  const child = spawn(process.execPath, [entry, "ssh", "--remote-dir", remote, "-p", "2222", "me@box"],
    { env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, NURELCODE_COMPANION_FAKE: mac }, stdio: ["ignore", "pipe", "pipe"] })
  t.after(() => child.kill("SIGKILL"))
  const output = []
  child.stdout.on("data", (chunk) => output.push(chunk))
  child.stderr.on("data", (chunk) => output.push(chunk))
  const changes = []
  const link = companionLink({ directory: remote, onChange: (info) => changes.push(info) })
  t.after(() => link.close())
  await link.start()
  await until(() => link.info(), "the companion reached the remote folder")
  assert.ok(Buffer.from((await link.request("clipboard.read", {})).png, "base64").equals(PNG))
  // A port nothing listens on now: a busy machine hands a guessed one to another process, and the forward then takes the next.
  const port = await freePort()
  const opened = await link.request("service.open", { port, host: "localhost", path: "/app?x=1" })
  assert.deepEqual([opened.port, opened.url], [port, `http://127.0.0.1:${port}/app?x=1`])
  await writeFile(end, "")
  const [code] = await once(child, "exit")
  assert.equal(code, 0, Buffer.concat(output).toString())
  await until(() => changes.at(-1) === undefined, "the companion ended with ssh")
  const calls = (await readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line))
  const folder = path.join(home, ".local", "state", "nurelcode", "mac-companion")
  assert.deepEqual(calls[0], ["-o", "ControlMaster=auto", "-o", `ControlPath=${path.join(folder, `ssh-${child.pid}.master`)}`, "-o", "ControlPersist=no", "-p", "2222", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4", "-o", "TCPKeepAlive=yes", "-o", "ConnectTimeout=10", "me@box"], "keepalives follow the user's own options")
  const forwarded = calls.find((args) => args.includes("-R"))
  assert.match(forwarded[forwarded.indexOf("-R") + 1], new RegExp(`^${remote}/[0-9a-f]{12}\\.sock:${path.join(folder, `ssh-${child.pid}.sock`)}$`))
  assert.ok(calls.some((args) => args.includes("-L") && args[args.indexOf("-L") + 1] === `127.0.0.1:${port}:localhost:${port}` && args.includes("forward")), "the port is forwarded with ssh -O forward -L")
  assert.deepEqual((await readdir(folder)).filter((name) => name.startsWith("ssh-")), [], "its sockets are gone")
  assert.match(Buffer.concat(output).toString(), /Plain ssh box can carry it too.*\n\n  nurelcode companion install box\n/s, "how plain ssh carries it too, once")
})

test("a remote companion folder too long for a socket's path: the socket goes to a short private folder there, linked from the companion folder, where NurelCode finds it", async (t) => {
  const root = await mkdtemp("/tmp/nc-")
  removeLast(t, root)
  const [bin, mac, home, runtime] = ["bin", "mac", "home", "run"].map((name) => path.join(root, name))
  // A home of over 48 characters makes the companion folder's sockets pass the 100 bytes sshd binds.
  const remote = path.join(root, "home", "a-rather-long-user-name-on-a-shared-build-machine", ".local", "state", "nurelcode", "companion")
  await Promise.all([bin, mac, home, runtime].map((folder) => mkdir(folder, { recursive: true, mode: 0o700 })))
  await writeFile(path.join(mac, "clipboard.png"), PNG)
  await writeFile(path.join(mac, "typed"), "")
  const end = path.join(root, "end")
  // A stand-in ssh whose remote machine is this one: a command through it runs in sh; -O forward -R
  // links the remote socket to the companion's, as sshd's listener would reach it.
  await writeFile(path.join(bin, "ssh"), `#!${process.execPath}
const fs = require("fs"), net = require("net"), child = require("child_process")
const args = process.argv.slice(2)
const master = args.find((arg, index) => args[index - 1] === "-o" && arg.startsWith("ControlPath=")).slice(12)
if (args.includes("ControlMaster=auto")) {
  const server = net.createServer().listen(master)
  const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(end)}) || !fs.existsSync(${JSON.stringify(root)})) { clearInterval(timer); server.close(() => process.exit(0)) } }, 25)
} else if (args.includes("-O") && args.includes("-R")) {
  const [target, socket] = args[args.indexOf("-R") + 1].split(":")
  if (Buffer.byteLength(target) > 100) { console.error("unix_listener: path too long"); process.exit(255) }
  fs.symlinkSync(socket, target)
} else if (!args.includes("-O")) {
  const ran = child.spawnSync("/bin/sh", ["-c", args.at(-1)], { encoding: "utf8" })
  process.stdout.write(ran.stdout)
  process.stderr.write(ran.stderr)
  process.exit(ran.status ?? 255)
}
`, { mode: 0o755 })
  const child = spawn(process.execPath, [entry, "ssh", "--remote-dir", remote, "me@box"],
    { env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, XDG_RUNTIME_DIR: runtime, NURELCODE_COMPANION_FAKE: mac }, stdio: ["ignore", "pipe", "pipe"] })
  t.after(() => child.kill("SIGKILL"))
  const output = []
  child.stdout.on("data", (chunk) => output.push(chunk))
  child.stderr.on("data", (chunk) => output.push(chunk))
  const link = companionLink({ directory: remote })
  t.after(() => link.close())
  await link.start()
  await until(() => link.info(), `the companion reached the remote folder: ${Buffer.concat(output)}`)
  assert.ok(Buffer.from((await link.request("clipboard.read", {})).png, "base64").equals(PNG))
  const [short] = await readdir(runtime)
  assert.match(short, /^nurelcode-[0-9a-f]{12}$/, "a folder named by a hash in the runtime folder")
  assert.equal((await stat(path.join(runtime, short))).mode & 0o777, 0o700)
  const [linked] = await readdir(remote)
  assert.equal(await realpath(path.join(remote, linked)), await realpath(path.join(runtime, short, linked)))
  await writeFile(end, "")
  const [code] = await once(child, "exit")
  assert.equal(code, 0, Buffer.concat(output).toString())
  assert.doesNotMatch(Buffer.concat(output).toString(), /did not reach/)
  // When no path fits, nurelcode remote tells HOST's UI why, which says so in place of "no companion".
  const told = companionLink({ directory: path.join(root, "none"), env: { NURELCODE_COMPANION_PROBLEM: "no short folder could be made there" } })
  t.after(() => told.close())
  await assert.rejects(told.request("clipboard.read", {}), /your Mac's companion did not reach this machine: no short folder could be made there/)
})

test("plain ssh: the companion rides along on each connection ssh shares in ~/.ssh, opens services through it, follows a new one under the same name, and lets go when it ends", async (t) => {
  // Short: the sockets' paths must fit macOS's 104 bytes.
  const root = await mkdtemp("/tmp/nc-")
  removeLast(t, root)
  const [bin, remote, mac, home] = ["bin", "remote", "mac", "home"].map((name) => path.join(root, name))
  await Promise.all([bin, remote, mac, home].map((folder) => mkdir(folder, { mode: 0o700 })))
  // ssh's own folder, as ssh makes it.
  await mkdir(path.join(home, ".ssh"), { mode: 0o700 })
  await writeFile(path.join(mac, "clipboard.png"), PNG)
  await writeFile(path.join(mac, "typed"), "")
  const log = path.join(root, "ssh.jsonl")
  // A stand-in ssh talking to a shared connection: a command prints the remote companion folder, and
  // -O forward -R links the remote socket to the companion's, as sshd's listener would reach it.
  await writeFile(path.join(bin, "ssh"), `#!${process.execPath}
const fs = require("fs")
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n")
if (args.includes("-O") && args.includes("-R")) {
  const [target, socket] = args[args.indexOf("-R") + 1].split(":")
  fs.symlinkSync(socket, target)
} else if (!args.includes("-O")) {
  if (fs.existsSync(${JSON.stringify(path.join(root, "refuse"))})) {
    console.error("the remote shell refused")
    process.exit(1)
  }
  if (fs.existsSync(${JSON.stringify(path.join(root, "hold"))}) && !fs.existsSync(${JSON.stringify(path.join(root, "release"))})) {
    fs.writeFileSync(${JSON.stringify(path.join(root, "pending"))}, "")
    fs.mkdirSync(${JSON.stringify(path.join(remote, "retired"))}, { recursive: true })
    const timer = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(path.join(root, "release"))})) return
      clearInterval(timer)
      console.log(${JSON.stringify(path.join(remote, "retired"))})
    }, 10)
    return
  }
  console.log(${JSON.stringify(remote)})
}
`, { mode: 0o755 })
  const companion = spawn(process.execPath, [entry, "companion"], { env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, NURELCODE_COMPANION_FAKE: mac }, stdio: ["ignore", "pipe", "pipe"] })
  t.after(() => companion.kill("SIGKILL"))
  const output = []
  companion.stdout.on("data", (chunk) => output.push(chunk))
  companion.stderr.on("data", (chunk) => output.push(chunk))
  await until(() => Buffer.concat(output).toString().includes("rides along on plain ssh"), "the companion started")
  const changes = []
  const link = companionLink({ directory: remote, onChange: (info) => changes.push(info) })
  t.after(() => link.close())
  await link.start()
  // What plain ssh makes once signed in to a host of the block: its shared connection's socket.
  const master = path.join(home, ".ssh", `nurelcode-${"ab12".repeat(10)}`)
  const listen = (file) => new Promise((resolve) => { const server = net.createServer().listen(file, () => resolve(server)) })
  // A connection the companion could not reach is tried again on a later look at ~/.ssh, with no change there.
  await writeFile(path.join(root, "refuse"), "")
  const first = await listen(master)
  t.after(() => first.close())
  await until(() => Buffer.concat(output).toString().includes("could not ride along"), "the refused setup is reported")
  await rm(path.join(root, "refuse"))
  await until(() => link.info(), "the companion rode along into the remote folder", 15000)
  // The user has just pressed a key: a loaded machine may take longer than that window to get here.
  await writeFile(path.join(mac, "typed"), "")
  assert.ok(Buffer.from((await link.request("clipboard.read", {})).png, "base64").equals(PNG))
  // A port nothing listens on now: a busy machine hands a guessed one to another process, and the forward then takes the next.
  const port = await freePort()
  assert.equal((await link.request("service.open", { port, host: "localhost", path: "/" })).url, `http://127.0.0.1:${port}/`, "services open over plain ssh too")
  const calls = async () => (await readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line))
  const through = (args) => args.includes(`ControlPath=${master}`) && args.includes("ControlMaster=no") && args.at(args.includes("-O") ? -1 : -2) === "nurelcode-companion.invalid"
    && args[args.indexOf("-F") + 1] === "/dev/null"
  assert.ok((await calls()).every(through), "only ever through the shared connection, with no config read and a destination that never resolves")
  assert.ok((await calls()).some((args) => args.includes("-L") && args[args.indexOf("-L") + 1] === `127.0.0.1:${port}:localhost:${port}`), "the port is forwarded with ssh -O forward -L")
  // ssh killed outright leaves its socket; the next ssh to that host puts a connection of its own there.
  const replaced = `${master}.next`
  const second = await listen(replaced)
  t.after(() => second.close())
  await rename(replaced, master)
  await until(async () => (await calls()).filter((args) => args.includes("-R")).length === 2, "the new connection is ridden along on")
  const targets = (await calls()).filter((args) => args.includes("-R")).map((args) => args[args.indexOf("-R") + 1].split(":")[0])
  assert.notEqual(targets[0], targets[1], "each forward under a new name: sshd binds none over a socket it left")
  await until(() => link.info(), "NurelCode finds it again")
  // The next connection ends while its remote setup is still answering; a fresh ssh arrives
  // after its socket was removed, before that answer. Its companion must wait for the old one.
  await writeFile(path.join(root, "hold"), "")
  const third = await listen(`${master}.pending`)
  t.after(() => third.close())
  await rename(`${master}.pending`, master)
  await until(() => existsSync(path.join(root, "pending")), "the next connection is awaiting remote setup")
  await rm(master, { force: true })
  await new Promise((resolve) => setTimeout(resolve, 200))
  const fourth = await listen(master)
  t.after(() => fourth.close())
  await new Promise((resolve) => setTimeout(resolve, 200))
  await writeFile(path.join(root, "release"), "")
  await until(async () => (await calls()).filter((args) => args.includes("-R")
    && path.dirname(args[args.indexOf("-R") + 1].split(":")[0]) === remote).length === 3,
    `a fresh connection after a pending removal is usable: ${Buffer.concat(output).toString()}`)
  await until(() => link.info(), "NurelCode finds the fresh connection")
  // The user has just pressed a key: a loaded machine may take longer than that window to get here.
  await writeFile(path.join(mac, "typed"), "")
  assert.ok(Buffer.from((await link.request("clipboard.read", {})).png, "base64").equals(PNG))
  // ssh removes its socket when the connection ends: the companion lets it go.
  fourth.close()
  await rm(master, { force: true })
  const folder = path.join(home, ".local", "state", "nurelcode", "mac-companion")
  await until(async () => (await readdir(folder)).every((name) => !name.startsWith("cm-")), "its socket for that connection is gone")
  await until(() => changes.at(-1) === undefined, "NurelCode sees the companion go")
  companion.kill("SIGTERM")
  const [code] = await once(companion, "exit")
  assert.equal(code, 0, Buffer.concat(output).toString())
  assert.match(Buffer.concat(output).toString(), /rides along on ssh's shared connection ab12ab12ab12 into /)
})

test("plain ssh to a host that refuses the companion (a git host): its connection is tried again ever later, a new one under its name too, and said once in a log kept under its size", async (t) => {
  const root = await mkdtemp("/tmp/nc-")
  removeLast(t, root)
  const [bin, mac, home] = ["bin", "mac", "home"].map((name) => path.join(root, name))
  await Promise.all([bin, mac, home].map((folder) => mkdir(folder, { mode: 0o700 })))
  await mkdir(path.join(home, ".ssh"), { mode: 0o700 })
  const tries = path.join(root, "tries.jsonl")
  // A stand-in ssh to a host with no shell: each command through the shared connection is refused, as GitHub refuses one.
  await writeFile(path.join(bin, "ssh"), `#!${process.execPath}
const fs = require("fs")
const args = process.argv.slice(2)
if (!args.includes("-O")) {
  fs.appendFileSync(${JSON.stringify(tries)}, JSON.stringify(Date.now()) + "\\n")
  console.error("Hi you! You've successfully authenticated, but GitHub does not provide shell access.")
  process.exit(1)
}
`, { mode: 0o755 })
  // The companion's log as its LaunchAgent writes it (appending), already past its limit.
  const folder = path.join(home, ".local", "state", "nurelcode", "mac-companion")
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const log = path.join(folder, "companion.log")
  const old = `${"an old line of the companion's log\n".repeat(32000)}`
  await writeFile(log, old)
  const output = await open(log, "a")
  t.after(() => output.close())
  const companion = spawn(process.execPath, [entry, "companion"], { env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, NURELCODE_COMPANION_FAKE: mac }, stdio: ["ignore", output.fd, output.fd] })
  t.after(() => companion.kill("SIGKILL"))
  const written = () => readFile(log, "utf8")
  await until(async () => (await written()).includes("rides along on plain ssh"), "the companion started", 15000)
  assert.equal(await readFile(`${log}.1`, "utf8"), old, "the log as it was is kept, once")
  assert.match(await written(), /^NurelCode's Mac companion listens on /, "the log starts again")
  const master = path.join(home, ".ssh", `nurelcode-${"cd34".repeat(10)}`)
  const listen = (file) => new Promise((resolve) => { const server = net.createServer().listen(file, () => resolve(server)) })
  const first = await listen(master)
  t.after(() => first.close())
  const times = async () => (await readFile(tries, "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number)
  await until(async () => (await times()).length === 1, "the first try", 15000)
  // The next ssh to that host puts a connection of its own there: it is not tried at once.
  const replaced = `${master}.next`
  const second = await listen(replaced)
  t.after(() => second.close())
  await rename(replaced, master)
  await until(async () => (await times()).length === 3, "two more tries", 30000)
  const [one, two, three] = await times()
  assert.ok(two - one >= 1900 && three - two >= 3900, `tries waited ${two - one} ms, then ${three - two} ms`)
  assert.equal((await written()).split("\n").filter((line) => line.includes("could not ride along")).length, 1, "said once")
  assert.match(await written(), /could not ride along on ssh's shared connection cd34cd34cd34: the companion folder there could not be used: Hi you! .*; trying again in 2 s, then less often\n/)
  assert.doesNotMatch(await written(), /\0/, "appended after the start again, with no gap")
})

test("nurelcode send refuses --to without a target rather than sending to whichever NurelCode it finds", async (t) => {
  const root = await mkdtemp("/tmp/nc-")
  removeLast(t, root)
  await writeFile(path.join(root, "notes.txt"), "notes\n")
  const sent = spawnSync(process.execPath, [entry, "send", path.join(root, "notes.txt"), "--to"], { env: { ...process.env, HOME: root }, encoding: "utf8" })
  assert.equal(sent.status, 1, sent.stderr)
  assert.match(sent.stderr, /--to needs a TARGET: a project folder, host, ssh destination or session id/)
  assert.equal(sent.stdout, "")
})

test("a connection the companion cannot ride along on is tried again ever later, said once, and given up after a few tries with one line saying why and how to try again", () => {
  const github = "the companion folder there could not be used: Hi you! You've successfully authenticated, but GitHub does not provide shell access."
  const tries = Array.from({ length: 9 }).reduce((all) => [...all, rideFailed(all.at(-1), github, "ab12ab12ab12", 0)], [])
  assert.deepEqual(tries.map((tried) => tried.tries), [1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.deepEqual(tries.slice(0, 7).map((tried) => tried.at), [2000, 4000, 8000, 16000, 32000, 64000, 120000], "each wait doubles, up to two minutes")
  assert.equal(tries[0].line, `could not ride along on ssh's shared connection ab12ab12ab12: ${github}; trying again in 2 s, then less often`)
  assert.deepEqual(tries.slice(1, 7).map((tried) => tried.line), Array(6).fill(undefined), "the tries between are not logged")
  assert.equal(tries[7].line, `stopped trying to ride along on ssh's shared connection ab12ab12ab12 after 8 tries: ${github}. A host without a shell (a git host) or whose sshd sets AllowStreamLocalForwarding no never takes the companion: leave it out (nurelcode companion uninstall HOST). Once it is fixed, nurelcode companion install restarts the companion, which tries again; a new connection to it is tried after an hour.`)
  assert.equal(tries[7].at, 3600000, "a new connection under that name waits an hour")
  assert.equal(tries[8].line, undefined, "said once")
  // Another reason is another problem: it counts from the start, and is said.
  const other = rideFailed(tries[3], "ssh did not forward the companion: remote port forwarding failed for listen path /home/me/.local/state/nurelcode/companion/0123456789ab.sock", "ab12ab12ab12", 0)
  assert.deepEqual([other.tries, other.at], [1, 2000])
  assert.match(other.line, /^could not ride along/)
  // A forward's socket is named anew at each try: the same refusal is the same reason.
  assert.equal(rideFailed(other, other.reason.replace("…", "fedcba987654"), "ab12ab12ab12", 0).tries, 2)
})

test("--remote-dir: a folder it makes is private; one already there is used only when it is the user's and private, never made so silently; NurelCode's own folder is made private", async (t) => {
  const root = await realpath(await mkdtemp("/tmp/nc-"))
  removeLast(t, root)
  const env = { PATH: "/usr/bin:/bin", HOME: path.join(root, "home") }
  const run = (folder) => spawnSync("/bin/sh", ["-c", COMPANION_FOLDER_SCRIPT, "nurelcode-companion", folder], { env, encoding: "utf8" })
  const mode = async (folder) => (await stat(folder)).mode & 0o777
  const made = path.join(root, "made", "deep")
  assert.equal(run(made).stdout.trim(), made)
  assert.equal(await mode(made), 0o700)
  const kept = path.join(root, "kept")
  await mkdir(kept, { mode: 0o700 })
  assert.equal(run(kept).stdout.trim(), kept, "a private folder of the user's is used as it is")
  for (const [name, open] of [["shared", 0o755], ["group", 0o750], ["writable", 0o703]]) {
    const folder = path.join(root, name)
    await mkdir(folder)
    await chmod(folder, open)
    const refused = run(folder)
    assert.equal(refused.status, 1, name)
    assert.equal(refused.stdout, "")
    assert.match(refused.stderr, new RegExp(`^${folder} is open to other users \\(d[rwx-]{9}\\): run chmod 700 on it there, or name another --remote-dir\\n$`))
    assert.equal(await mode(folder), open, `${name} is left as it was`)
  }
  await writeFile(path.join(root, "file"), "")
  assert.equal(run(path.join(root, "file")).stderr, `${path.join(root, "file")} is not a folder of yours\n`)
  // The companion folder NurelCode keeps there is its own: made private whatever it was.
  const own = path.join(root, "home", ".local", "state", "nurelcode", "companion")
  await mkdir(own, { recursive: true })
  await chmod(own, 0o755)
  assert.equal(run("").stdout.trim(), own)
  assert.equal(await mode(own), 0o700)
})

test("a script for HOST runs in its sh whatever its login shell: ssh is handed sh -c and one quoted word of letters, digits and printf's escapes, which tcsh and csh run too", async (t) => {
  const root = await realpath(await mkdtemp("/tmp/nc-"))
  removeLast(t, root)
  // Lines, quotes of both kinds, $, \, !, % and a letter outside ASCII, in the script, its arguments and a variable.
  const script = `printf '%s|' "$0" "$@"
echo "$THEME" 'single' "double" \\\\ 100% !x
if [ "$1" = "it's" ]; then echo é; fi`
  const args = ["it's", "two words", "a!b", "line\nbreak", "%s", "\\n"]
  const command = remoteScript(script, "nurelcode-test", args, ["THEME=castle keep!"])
  assert.match(command, /^sh -c 'eval "\$\(printf '\\''(?:[A-Za-z0-9 _.,:/=+]|\\[0-7]{3})*'\\''\)"' nurelcode-test$/)
  const env = { PATH: "/usr/bin:/bin", HOME: root }
  const expected = spawnSync("/bin/sh", ["-c", script, "nurelcode-test", ...args], { env: { ...env, THEME: "castle keep!" }, encoding: "utf8" })
  assert.equal(expected.stdout, "nurelcode-test|it's|two words|a!b|line\nbreak|%s|\\n|castle keep! single double \\ 100% !x\né\n")
  // sshd runs the command with the login shell's -c; tcsh and csh read no startup file here (-f).
  const shells = ["/bin/sh", "/bin/bash", "/bin/dash", "/bin/zsh", "/bin/ksh", "/bin/tcsh", "/bin/csh"].filter((shell) => existsSync(shell))
  for (const shell of shells) {
    const ran = spawnSync(shell, [...shell.endsWith("csh") ? ["-f"] : [], "-c", command], { env, encoding: "utf8" })
    assert.deepEqual([ran.stdout, ran.stderr], [expected.stdout, ""], shell)
  }
  // The script quoted once as it is: tcsh refuses a quoted word that spans lines.
  if (existsSync("/bin/tcsh")) assert.match(spawnSync("/bin/tcsh", ["-f", "-c", `sh -c '${script}'`], { env, encoding: "utf8" }).stderr, /Unmatched '/)
})

test("nurelcode ssh asks for a terminal when it runs a command from one, unless its options choose", () => {
  const option = (args, terminal = true) => terminalOption(splitSsh(args), terminal)
  // ssh gives a command no terminal of its own accord: tmux attach would end with "not a terminal".
  assert.deepEqual(option(["user@198.51.100.8", "tmux", "attach", "-t", "0"]), ["-t"])
  assert.deepEqual(option(["-p", "2222", "me@build-box", "tmux", "attach"]), ["-t"])
  for (const chosen of [["-t", "h", "tmux"], ["-T", "h", "ls"], ["-qt", "h", "x"], ["-o", "RequestTTY=no", "h", "x"], ["-oRequestTTY=force", "h", "x"],
    ["-vo", "RequestTTY=no", "h", "x"], ["-s", "h", "sftp"]])
    assert.deepEqual(option(chosen), [], chosen.join(" "))
  assert.deepEqual(option(["-E", "-t", "h", "x"]), ["-t"], "a value is no flag")
  assert.deepEqual(option(["h"]), [], "an interactive login gets ssh's own terminal")
  assert.deepEqual(option(["h", "tmux"], false), [], "no terminal here, none asked there")
})
