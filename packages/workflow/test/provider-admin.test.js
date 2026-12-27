import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile, readdir } from "node:fs/promises"
import path from "node:path"
import { changeProvider, providerRows, testProvider } from "../src/provider-admin.js"
import { loadRegistry, projectKey, saveRegistry } from "../src/registry.js"
import { connectionServers } from "../src/connector.js"
import { buildConfig } from "../src/config.js"
import { KEY, fakeGateway, folder, gatewayRegistry } from "./fixtures/nurel-gateway.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
const row = async (file, id) => providerRows(await loadRegistry(file)).find((item) => item.id === id)

test("old example providers retire reversibly, no checks, edits stay, and a removed provider stays gone", async (t) => {
  const directory = await folder(t)
  const file = path.join(directory, "workflow.json")
  const registry = await gatewayRegistry()
  Object.assign(registry.providers, structuredClone(example.providers))
  registry.providers["image-local"].timeoutMs++
  await saveRegistry(file, registry)
  const view = await loadRegistry(file)
  assert.equal(view.providers.lan, undefined)
  assert.equal(view.providers.ollama, undefined)
  assert.ok(view.providers["image-local"])
  assert.ok(!connectionServers(view).some((item) => item.host.endsWith(":11434")))
  const off = await row(file, "ollama")
  assert.equal(off.disabled, true)
  await changeProvider(file, off, "enable")
  await assert.rejects(changeProvider(file, off, "remove"), /changed/)
  await changeProvider(file, await row(file, "ollama"), "change-address", "http://localhost:12345")
  assert.equal((await row(file, "ollama")).url, "http://localhost:12345/v1")
  await changeProvider(file, await row(file, "ollama"), "disable")
  await changeProvider(file, await row(file, "ollama"), "remove")
  assert.equal(await row(file, "ollama"), undefined)
  assert.ok((await readdir(path.join(directory, "backups"))).length)
  buildConfig(await loadRegistry(file), file, directory, { NUREL_CONNECT_KEY: KEY })
})

test("protects defaults, other projects and stale dialogs, tests without writing", async (t) => {
  const directory = await folder(t)
  const file = path.join(directory, "workflow.json")
  const gateway = await fakeGateway(t)
  const registry = await gatewayRegistry()
  registry.providers.nurel.baseURL = gateway.url + "/v1"
  registry.providers.another = structuredClone(registry.providers.nurel)
  registry.projects = { [projectKey(directory)]: { workspace: directory, main: "another/main" } }
  await saveRegistry(file, registry)
  const before = await readFile(file, "utf8")
  for (const id of ["nurel", "another"]) {
    const item = await row(file, id)
    assert.match(await testProvider(file, item, { NUREL_CONNECT_KEY: KEY }), /answered/)
    for (const action of ["disable", "remove"]) await assert.rejects(changeProvider(file, item, action), /Move these choices/)
  }
  assert.equal(await readFile(file, "utf8"), before)
})
