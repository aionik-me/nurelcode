import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { readCatalog } from "../src/catalog.js"
import { BROWSE, catalogRows, toggled } from "../src/ui/catalog-model.js"

// The trimmed live catalogue snapshot, as the add-a-server dialog reads it (src/endpoint-setup.js keeps tools models).
const snapshot = JSON.parse(await readFile(new URL("./fixtures/openrouter-models.json", import.meta.url), "utf8")).data
const models = (await readCatalog(undefined, async () => Response.json({ data: snapshot }))).filter((model) => model.tools)

test("the catalogue browser lists every tool model with its price and context, under the CLI's filters", () => {
  const all = catalogRows(models)
  assert.equal(all.title, `${models.length} of ${models.length} OpenRouter models`)
  assert.deepEqual(all.filters.map((row) => row.value), ["filter:free", "filter:vision", "filter:reasoning", "filter:context", "filter:sort"])
  const row = (shown, id) => shown.rows.find((item) => item.value === id)
  assert.equal(row(all, "openai/gpt-6.2-astra-pro").description, "$8.00 in · $40.00 out /M · 1M context · images · reasoning")
  assert.equal(row(all, "qwen/qwen4-35b-a3b").description, "$0.06 in · $0.36 out /M · 1M context · images · reasoning")
  assert.match(row(all, "~recursive/flint-latest:free").description, /^free · 256K context/)
  assert.deepEqual(all.rows.map((item) => item.value), [...all.rows.map((item) => item.value)].sort((a, b) => models.find((m) => m.id === a).name.localeCompare(models.find((m) => m.id === b).name)), "by name first")
  const free = catalogRows(models, toggled(BROWSE, "filter:free"))
  assert.deepEqual(free.rows.map((item) => item.value), ["~recursive/flint-latest:free"])
  assert.equal(free.filters[0].title, "Free only: on")
  const large = toggled(toggled(toggled(BROWSE, "filter:context"), "filter:context"), "filter:context")
  assert.equal(large.context, 262144)
  assert.ok(catalogRows(models, large).rows.every((item) => models.find((model) => model.id === item.value).context_length >= 262144))
  assert.equal(toggled({ ...BROWSE, context: 1048576 }, "filter:context").context, 0, "the context toggle comes back to any")
  const cheap = catalogRows(models, toggled(BROWSE, "filter:sort"))
  assert.equal(cheap.filters[4].title, "Sort: price")
  assert.equal(cheap.rows[0].value, "~recursive/flint-latest:free", "lowest input price first")
  const seeing = catalogRows(models, toggled(toggled(BROWSE, "filter:vision"), "filter:reasoning"))
  assert.ok(seeing.rows.every((item) => /images · reasoning/.test(item.description)))
  const added = catalogRows(models, BROWSE, ["qwen/qwen4-35b-a3b"])
  assert.match(added.title, /· 1 added$/)
  assert.match(row(added, "qwen/qwen4-35b-a3b").description, /^✓ added · /)
})
