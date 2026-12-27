import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { access, mkdir, mkdtemp, readdir, readFile, realpath, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { godotArgsRefusal, planGodot, runGodot } from "../src/plugins/godot/run.js"
import { fakeGodot } from "./fixtures/fake-godot.js"
import { removeLast } from "./fixtures/remove-last.js"

async function folder(t, prefix = "nurel-godot-docs-") {
  const made = await realpath(await mkdtemp(path.join(tmpdir(), prefix)))
  removeLast(t, made)
  return made
}

// What the editor's help cache holds for the fixture classes, as docs.gd writes it.
const HELP = {
  WebSocketMultiplayerPeer: { brief: "\n\t\tBase class for WebSocket server and client.\n\t", keywords: "", deprecated: null,
    members: { create_client: ["\n\t\t\t\tStarts a new multiplayer client connecting to the given [param url]. TLS certificates will be verified.", null] } },
  WebSocketPeer: { brief: "A WebSocket connection.", keywords: "", deprecated: null, members: {} },
  TCPServer: { brief: "A TCP server.", keywords: "", deprecated: null, members: {} },
  CharacterBody3D: { brief: "A 3D physics body specialized for characters moved by script.", keywords: "", deprecated: null,
    members: { move_and_slide: ["Moves the body based on [member velocity]. If the body collides, it slides.", null] } },
  Node3D: { brief: "Base object in 3D space, inherited by all 3D nodes.", keywords: "", deprecated: null, members: { position: ["Position (translation) of this node in parent space.", null] } },
  "@GDScript": { brief: "Built-in GDScript constants, functions, and annotations.", keywords: "", deprecated: null,
    members: { "@export_range": ["Export an [int], [float], [code]Array[lb]int[rb][/code] property as a range value. See also [annotation @export].", null] } },
  MultiplayerPeer: { brief: "Abstract class for specialized PacketPeers used by the MultiplayerAPI.", keywords: "network", deprecated: null,
    members: { TARGET_PEER_BROADCAST: ["Packets are sent to all connected peers.", "Use [constant TARGET_PEER_SERVER] instead."] } },
}

async function docs(t, fake, data, query, kind) {
  const workspace = await folder(t, "nurel-godot-docs-ws-")
  return runGodot({ workspace, directory: workspace, args: { action: "docs", query, ...kind ? { kind } : {} }, find: async () => fake, env: { ...process.env, XDG_DATA_HOME: data } })
}

// A new size and time for the fake, so this process reads its index again as a new process would.
const touch = (fake, seconds) => utimes(fake.executable, seconds, seconds)

test("docs takes a query and a kind and no project; other actions' arguments are refused before Godot starts", async (t) => {
  const root = await folder(t)
  assert.match(godotArgsRefusal({ action: "docs", query: "Node", scene: "main.tscn" }), /scene is not read by action docs, which takes query, kind, path, timeout_seconds/)
  assert.match(godotArgsRefusal({ action: "check", query: "Node" }), /query is not read by action check/)
  await assert.rejects(planGodot(root, { action: "docs" }), /docs takes a query: a Godot class, a Class\.member or a few words/)
  await assert.rejects(planGodot(root, { action: "docs", query: "  " }), /docs takes a query/)
  await assert.rejects(planGodot(root, { action: "docs", query: "Node", kind: "operator" }), /kind is one of class, method, property, signal, constant, enum/)
  assert.deepEqual(await planGodot(root, { action: "docs", query: " Node ", kind: "signal" }), { action: "docs", query: "Node", kind: "signal", timeoutMs: 180000 }, "no project.godot is needed")
})

test("docs builds the reference once per Godot version into NurelCode's data folder, outside any project, then answers from memory; a damaged index is rebuilt", async (t) => {
  const fake = await fakeGodot(t, { help: HELP, own: false })
  const data = await folder(t, "nurel-godot-docs-data-")
  const index = path.join(data, "nurelcode", "godot", "4.7.2", "docs", "index.json")
  const workspace = await folder(t, "nurel-godot-docs-ws-")
  const first = await runGodot({ workspace, directory: workspace, args: { action: "docs", query: "WebSocketMultiplayerPeer" }, find: async () => fake, env: { ...process.env, XDG_DATA_HOME: data } })
  assert.deepEqual(await readdir(workspace), [], "nothing is written into the caller's folder")
  assert.deepEqual([first.godot, first.action, first.project], ["fake Godot", "docs", undefined])
  assert.match(first.index, /^built from Godot 4\.7\.2's own reference in [\d.]+ s: 15 classes, [\d.]+ MB$/)
  assert.equal(first.answer, [
    "class WebSocketMultiplayerPeer < MultiplayerPeer < PacketPeer < RefCounted < Object  (Godot 4.7.2)",
    "Base class for WebSocket server and client.",
    "methods (2):",
    "  create_client(url: String, tls_client_options: TLSOptions = null) -> Error",
    "  get_peer(peer_id: int) const -> WebSocketPeer",
    "properties (1):",
    "  handshake_timeout: float = 3.0",
  ].join("\n"))
  const calls = await fake.calls()
  assert.equal(calls.length, 4, calls.join("\n"))
  assert.ok(calls.every((call) => /^--headless --log-file \S+ --path \S+\/docs-project /.test(call) && !call.includes(workspace)), "headless, in a scratch project")
  assert.match(calls[0], / --version$/)
  assert.match(calls[1], / --doctool \S+\/doctool$/)
  assert.match(calls[2], / --editor --quit$/)
  assert.match(calls[3], / --script \S+\/src\/plugins\/godot\/docs\.gd -- \S+\/home\/Library\/Caches\/Godot\/editor_doc_cache-4\.7\.res \S+\/help\.json$/)
  assert.deepEqual(await fake.ran(), Array(4).fill(fake.executable), "a Godot that keeps its data under HOME runs as it is")
  const stored = JSON.parse(await readFile(index, "utf8"))
  assert.equal(stored.version, "4.7.2.stable.custom_build")
  assert.equal(stored.classes.CharacterBody3D.members.find((member) => member.name === "move_and_slide").about, "Moves the body based on velocity.")

  // The same process answers from memory: no Godot runs.
  const member = await docs(t, fake, data, "WebSocketMultiplayerPeer.create_client")
  assert.equal(member.answer, "WebSocketMultiplayerPeer.create_client(url: String, tls_client_options: TLSOptions = null) -> Error  [method]\n  Starts a new multiplayer client connecting to the given url.")
  assert.equal(member.index, undefined)
  assert.equal((await fake.calls()).length, 4)

  // Another process reads the index from disk: Godot only reports its version.
  await touch(fake, 1000)
  assert.match((await docs(t, fake, data, "CharacterBody3D.move_and_slide")).answer, /^CharacterBody3D\.move_and_slide\(\) -> bool  \[method\]/)
  assert.deepEqual((await fake.calls()).slice(4).map((call) => call.split(" ").at(-1)), ["--version"])

  // A damaged index is built again, as is one of another version.
  await writeFile(index, "{\"format\":1,\"version\":\"4.7.2.stable.custom_build\",\"classes\":{")
  await touch(fake, 2000)
  const rebuilt = await docs(t, fake, data, "TCPServer.listen")
  assert.match(rebuilt.index, /^built from Godot 4\.7\.2's own reference/)
  assert.equal(rebuilt.answer, "TCPServer.listen(port: int, bind_address: String = \"*\") -> Error  [method]")
  assert.equal((await fake.calls()).filter((call) => call.includes("--doctool")).length, 2)
  // So is valid JSON whose classes or members lack what an answer reads.
  for (const [count, classes] of [{ Node: { members: [null] } }, { Node: { members: [{ kind: "method", name: 3, signature: "x()" }] } }, { Node: null }, { Node: { members: [], brief: 7 } }].entries()) {
    await writeFile(index, JSON.stringify({ format: 1, version: "4.7.2.stable.custom_build", classes }))
    await touch(fake, 2100 + count)
    const again = await docs(t, fake, data, "TCPServer.listen")
    assert.match(again.index, /^built from Godot 4\.7\.2's own reference/, JSON.stringify(classes))
    assert.equal(again.answer, "TCPServer.listen(port: int, bind_address: String = \"*\") -> Error  [method]")
  }
  await writeFile(path.join(fake.bin, "version"), "4.8.0.stable\n")
  await touch(fake, 3000)
  assert.match((await docs(t, fake, data, "Node")).index, /^built from Godot 4\.8\.0's own reference/)
  await access(path.join(data, "nurelcode", "godot", "4.8.0", "docs", "index.json"))
})

test("docs answers a class, a member found through the bases, a bare name, an enum, GDScript's built-ins and words, and names the closest real ones for a guess", async (t) => {
  const fake = await fakeGodot(t, { help: HELP, own: false })
  const data = await folder(t, "nurel-godot-docs-data-")
  const ask = async (query, kind) => (await docs(t, fake, data, query, kind)).answer
  assert.equal(await ask("WebSocketMultiplayerServer"), "no class WebSocketMultiplayerServer in Godot 4.7.2; closest: WebSocketMultiplayerPeer, WebSocketPeer, SocketServer, MultiplayerPeer, TCPServer")
  assert.match(await ask("KinematicBody"), /^no class KinematicBody in Godot 4\.7\.2: KinematicBody is Godot 3, Godot 4 has CharacterBody3D; closest: /)
  assert.equal(await ask("WebSocketServer.create_client"), "no class WebSocketServer in Godot 4.7.2: WebSocketServer is Godot 3, Godot 4 has WebSocketMultiplayerPeer.create_server(port), or TCPServer with WebSocketPeer.accept_stream(); closest: SocketServer, WebSocketPeer, WebSocketMultiplayerPeer, TCPServer\ncreate_client is in WebSocketMultiplayerPeer")
  assert.equal(await ask("characterbody3d.position"), [
    "CharacterBody3D inherits it from Node3D (CharacterBody3D < PhysicsBody3D < CollisionObject3D < Node3D < Node < Object):",
    "Node3D.position: Vector3 = Vector3(0, 0, 0)  [property]",
    "  Position (translation) of this node in parent space.",
  ].join("\n"), "any case; an overridden default stays with its base")
  assert.equal(await ask("CharacterBody3D.move_and_slid()"), "no member move_and_slid in CharacterBody3D or its bases (CharacterBody3D < PhysicsBody3D < CollisionObject3D < Node3D < Node < Object) in Godot 4.7.2\nclosest: move_and_slide, move_and_collide")
  assert.equal(await ask("CharacterBody3D.move_and_slide", "property"), "CharacterBody3D.move_and_slide is no property:\nCharacterBody3D.move_and_slide() -> bool  [method]\n  Moves the body based on velocity.")
  assert.equal(await ask("WebSocketMultiplayerPeer", "property"), "class WebSocketMultiplayerPeer < MultiplayerPeer < PacketPeer < RefCounted < Object  (Godot 4.7.2)\nBase class for WebSocket server and client.\nproperties (1):\n  handshake_timeout: float = 3.0")
  assert.equal(await ask("MultiplayerPeer"), [
    "class MultiplayerPeer < PacketPeer < RefCounted < Object  (Godot 4.7.2)",
    "Abstract class for specialized PacketPeers used by the MultiplayerAPI.",
    "signals (1):",
    "  peer_connected(id: int)",
    "enums (1):",
    "  enum ConnectionStatus: CONNECTION_DISCONNECTED = 0, CONNECTION_CONNECTING = 1, CONNECTION_CONNECTED = 2",
    "constants (1):",
    "  TARGET_PEER_BROADCAST = 0",
  ].join("\n"))
  assert.equal(await ask("MultiplayerPeer.TARGET_PEER_BROADCAST"), "MultiplayerPeer.TARGET_PEER_BROADCAST = 0  [constant]\n  Packets are sent to all connected peers.\n  deprecated: Use TARGET_PEER_SERVER instead.")
  assert.equal(await ask("ConnectionStatus"), "enum MultiplayerPeer.ConnectionStatus: CONNECTION_DISCONNECTED = 0, CONNECTION_CONNECTING = 1, CONNECTION_CONNECTED = 2")
  assert.equal(await ask("CONNECTION_CONNECTED"), "MultiplayerPeer.CONNECTION_CONNECTED = 2  [constant of enum ConnectionStatus]")
  assert.equal(await ask("Error"), "enum @GlobalScope.Error: OK = 0, FAILED = 1")
  assert.equal(await ask("lerp"), "@GlobalScope.lerp(from: Variant, to: Variant, weight: Variant) -> Variant  [method]")
  assert.equal(await ask("export_range"), "@GDScript.@export_range(min: float, max: float, step: float = 1.0, extra_hints: String = \"\", ...)  [annotation]\n  Export an int, float, Array[int] property as a range value.")
  assert.equal(await ask("Node._ready"), "Node._ready() virtual -> void  [method]")
  assert.equal(await ask("move_and_slid"), "no class or member move_and_slid in Godot 4.7.2; closest: move_and_slide (CharacterBody3D), move_and_collide (PhysicsBody3D)")
  assert.equal(await ask("websocket server"), [
    "classes in Godot 4.7.2 for \"websocket server\":",
    "  WebSocketMultiplayerPeer < MultiplayerPeer: Base class for WebSocket server and client.",
    "  WebSocketPeer < PacketPeer: A WebSocket connection.",
    "  TCPServer < SocketServer: A TCP server.",
    "  SocketServer < RefCounted",
  ].join("\n"))
  assert.equal(await ask("network peers", "class"), "classes in Godot 4.7.2 for \"network peers\":\n  MultiplayerPeer < PacketPeer: Abstract class for specialized PacketPeers used by the MultiplayerAPI.", "keywords count")
  assert.equal(await ask("client connecting", "method"), "members:\n  WebSocketMultiplayerPeer.create_client(url: String, tls_client_options: TLSOptions = null) -> Error")
  assert.equal(await ask("quantum teleporter"), "nothing in Godot 4.7.2 matches \"quantum teleporter\"; try fewer or other words, or a class name")
})

test("a self-contained Godot builds the index from a private copy with its own _sc_ beside the index, never from the install, and the copy is removed", async (t) => {
  const fake = await fakeGodot(t, { help: HELP, own: false })
  await writeFile(path.join(fake.bin, "_sc_"), "")
  const data = await folder(t, "nurel-godot-docs-data-")
  const docsFolder = path.join(data, "nurelcode", "godot", "4.7.2", "docs")
  // A copy a dead build left behind goes.
  await mkdir(path.join(docsFolder, "godot-1-deadbeef"), { recursive: true })
  const built = await docs(t, fake, data, "TCPServer")
  assert.match(built.index, /^built from Godot 4\.7\.2's own reference/)
  const ran = await fake.ran()
  assert.equal(ran[0], fake.executable, "only --version asks the install, which reads no editor data")
  assert.equal(ran.length, 4)
  for (const executable of ran.slice(1)) assert.match(executable, new RegExp(`^${docsFolder}/godot-${process.pid}-[0-9a-f]{8}/godot$`))
  assert.ok((await fake.calls()).slice(1).every((call) => !call.includes(fake.bin)), "no build call names the install's folder")
  assert.deepEqual((await readdir(docsFolder)).filter((name) => name.startsWith("godot-") || name === "index.json"), ["index.json"], "the copy and the dead one are gone")
  assert.deepEqual((await readdir(fake.bin)).sort(), ["_sc_", "calls.log", "exe.log", "godot", "help.json", "version"], "nothing was written beside the install")
})

test("without the editor's help the index keeps every signature; a Godot whose --doctool writes nothing is reported and nothing is cached", async (t) => {
  const fake = await fakeGodot(t, { help: HELP, own: false })
  const data = await folder(t, "nurel-godot-docs-data-")
  await writeFile(path.join(fake.bin, "no-help"), "")
  const bare = await docs(t, fake, data, "CharacterBody3D.move_and_slide")
  assert.match(bare.index, /, without descriptions \(the editor wrote no help cache\)$/)
  assert.equal(bare.answer, "CharacterBody3D.move_and_slide() -> bool  [method]")
  const other = await folder(t, "nurel-godot-docs-data-")
  await writeFile(path.join(fake.bin, "no-dump"), "")
  await touch(fake, 1000)
  await assert.rejects(docs(t, fake, other, "Node"), /fake Godot wrote no class reference with --doctool: ERROR: Argument supplied to --doctool must be a valid directory path\./)
  await assert.rejects(access(path.join(other, "nurelcode", "godot", "4.7.2", "docs", "index.json")))
})

// Every file under folder with its SHA-256, by path.
async function snapshot(folder) {
  const names = (await readdir(folder, { recursive: true, withFileTypes: true })).map((entry) => ({ name: path.relative(folder, path.join(entry.parentPath ?? entry.path, entry.name)), file: entry.isFile() }))
  return Object.fromEntries(await Promise.all(names.sort((a, b) => a.name.localeCompare(b.name))
    .map(async (entry) => [entry.name, entry.file ? createHash("sha256").update(await readFile(path.join(folder, entry.name))).digest("hex") : "folder"])))
}

// Real Godot: NURELCODE_GODOT (NurelCode's own 4.7.2 here), its index built into a scratch data folder.
test("real Godot: docs builds the 4.7.2 reference and answers exact signatures and the closest real class", { skip: !process.env.NURELCODE_GODOT && "NURELCODE_GODOT is not set", timeout: 180000 }, async (t) => {
  const data = await folder(t, "nurel-godot-docs-data-")
  const workspace = await folder(t, "nurel-godot-docs-ws-")
  const env = { ...process.env, XDG_DATA_HOME: data }
  const ask = (query, kind) => runGodot({ workspace, directory: workspace, args: { action: "docs", query, ...kind ? { kind } : {} }, env })
  // The install's editor data, shared with the user's own checks and imports, stays byte for byte.
  const bundle = /^(.+\.app)\/Contents\/MacOS\//.exec(process.env.NURELCODE_GODOT)?.[1]
  const editorData = path.join(path.dirname(bundle ?? process.env.NURELCODE_GODOT), "editor_data")
  const before = await snapshot(editorData).catch(() => ({}))
  const started = Date.now()
  const client = await ask("WebSocketMultiplayerPeer.create_client")
  t.diagnostic(`${client.index}; first answer in ${Date.now() - started} ms`)
  assert.deepEqual(await snapshot(editorData).catch(() => ({})), before, "the build left the install's editor_data as it was")
  assert.deepEqual((await readdir(path.join(data, "nurelcode", "godot", "4.7.2", "docs"))).filter((name) => name.startsWith("godot-")), [], "the private copy is gone")
  assert.match(client.index, /^built from Godot 4\.7\.2's own reference in [\d.]+ s: \d{3,} classes, [\d.]+ MB$/)
  assert.match(client.answer, /^WebSocketMultiplayerPeer\.create_client\(url: String, tls_client_options: TLSOptions = null\) -> Error {2}\[method\]\n {2}Starts a new multiplayer client/)
  const guessed = await ask("WebSocketMultiplayerServer")
  assert.match(guessed.answer, /^no class WebSocketMultiplayerServer in Godot 4\.7\.2; closest: WebSocketMultiplayerPeer, .*WebSocketPeer/)
  const slide = Date.now()
  assert.match((await ask("CharacterBody3D.move_and_slide")).answer, /^CharacterBody3D\.move_and_slide\(\) -> bool {2}\[method\]\n {2}Moves the body based on velocity\./)
  t.diagnostic(`a later answer in ${Date.now() - slide} ms`)
  assert.match((await ask("@export_range")).answer, /^@GDScript\.@export_range\(min: float, max: float, step: float = 1\.0, extra_hints: String = "", \.\.\.\) {2}\[annotation\]/)
  assert.match((await ask("Error")).answer, /^enum @GlobalScope\.Error: OK = 0, FAILED = 1, /)
  const node = (await ask("Node")).answer.split("\n")
  assert.ok(node.length <= 40 && node.every((line) => line.length <= 420), "a large class is answered by name within 40 lines")
  assert.deepEqual([node[0], node.at(-1)], ["class Node < Object  (Godot 4.7.2)", "Ask Node.name for an exact signature, or a kind for one kind."])
  assert.deepEqual(await readdir(workspace), [])
})
