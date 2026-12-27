import { appendFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { createHash } from "node:crypto"
import { createInterface } from "node:readline"

const settings = JSON.parse(await readFile(process.env.NUREL_REA_DOCKER_FIXTURE, "utf8"))
const args = process.argv.slice(2)
await appendFile(settings.log, JSON.stringify(args) + "\n")
await mkdir(settings.containers, { recursive: true })
const files = () => readdir(settings.containers)
const records = async () => Promise.all((await files()).map(async (file) => ({ file, value: JSON.parse(await readFile(path.join(settings.containers, file), "utf8")) })))
if (args[0] === "container") {
  if (settings.mode === "cleanup-denied") { process.stderr.write("fixture cleanup denied\n"); process.exitCode = 1 }
  else if (args[1] === "ls") {
    const filter = args[args.indexOf("--filter") + 1]
    for (const record of await records()) if (filter === `name=^${record.value.Name}$`) process.stdout.write(record.value.Id + "\n")
  } else if (args[1] === "inspect") {
    const record = (await records()).find((item) => item.value.Id === args[2])
    if (!record) process.exitCode = 1
    if (record) process.stdout.write(JSON.stringify([settings.mode === "wrong-owner" ? { ...record.value, Config: { Labels: {} } } : record.value]))
  } else if (args[1] === "rm") {
    const record = (await records()).find((item) => item.value.Id === args.at(-1))
    if (record) await rm(path.join(settings.containers, record.file))
    process.stdout.write(args.at(-1) + "\n")
  } else throw new Error("Unexpected fixture Docker operation")
} else {
  if (args[0] !== "run") throw new Error("Unexpected fixture Docker operation")
  const name = args[args.indexOf("--name") + 1]
  const labels = Object.fromEntries(args.flatMap((value, index) => value === "--label" ? [[args[index + 1].split("=")[0], args[index + 1].split("=")[1]]] : []))
  const owner = labels["io.nurelcode.rea.owner"]
  const container = { Id: createHash("sha256").update(owner).digest("hex"), Name: "/" + name, Config: { Labels: labels } }
  await writeFile(path.join(settings.containers, owner + ".json"), JSON.stringify(container))
  const writable = args.find((value) => value.startsWith("type=bind,source=") && value.endsWith("target=/nurel-evidence"))
  const directory = writable.slice("type=bind,source=".length, -",target=/nurel-evidence".length)
  const readonly = args.find((value) => value.startsWith("type=bind,source=") && value.endsWith(",readonly"))
  const mount = Object.fromEntries(readonly.split(",").filter((value) => value.includes("=")).map((value) => {
    const index = value.indexOf("=")
    return [value.slice(0, index), value.slice(index + 1)]
  }))
  if (mount.source !== mount.target || args[args.indexOf("--workdir") + 1] !== mount.target) throw new Error("Fixture expected path-preserving project mount and working directory")
  const response = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n")
  let target
  let imported = false
  for await (const line of createInterface({ input: process.stdin })) {
    const message = JSON.parse(line)
    if (message.method === "initialize") response(message.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "rea-fixture", version: "6.4.0" } })
    if (message.method === "tools/list") response(message.id, { tools: ["analyze_javascript_application", "binary_session", "capture_process_scenario"].map((name) => ({ name, description: name, inputSchema: name === "analyze_javascript_application"
      ? { type: "object", properties: { input_path: { type: "string" } }, required: ["input_path"] } : { type: "object", properties: {} } })) })
    if (message.method !== "tools/call") continue
    const name = message.params.name
    const input = message.params.arguments
    if (name === "analyze_javascript_application" && (typeof input.input_path !== "string" || !path.isAbsolute(input.input_path)
      || path.resolve(input.input_path) !== mount.target && !path.resolve(input.input_path).startsWith(mount.target + path.sep))) {
      response(message.id, { isError: true, content: [{ type: "text", text: "input_path is outside the mounted project" }] })
      continue
    }
    if (name === "export_evidence_bundle") {
      if (settings.mode !== "export-error") await writeFile(path.join(directory, "bundle.json"), JSON.stringify({ target, records: ["ev_fixture"] }))
      response(message.id, { content: [{ type: "text", text: "export" }], ...(settings.mode === "export-error" ? { isError: true } : {}) })
    } else if (name === "import_evidence_bundle") {
      target = JSON.parse(await readFile(path.join(directory, "bundle.json"), "utf8")).target
      imported = true
      response(message.id, { content: [{ type: "text", text: "import" }] })
    } else if (name === "close_binary") response(message.id, { content: [{ type: "text", text: "closed" }] })
    else {
      target = input.input_path ?? target
      if (input.hang) continue
      response(message.id, { content: [{ type: "text", text: "Static findings" }], structuredContent: {
        evidence_id: "ev_fixture", normalized_result: { target, imported, ...(input.large ? { detail: "x".repeat(40000) } : {}) },
      } })
    }
  }
  // Deliberately leave the simulated container after CLI exit. Runtime cleanup
  // must inspect and remove its exact identity, not equate pipe EOF with stop.
}
