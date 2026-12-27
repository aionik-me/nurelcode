import assert from "node:assert/strict"
import { fetchInit } from "../../src/engine/index.js"

// Model a backend SDK that calls its configured fetch with a Request object.
export default async function requestFetchPlugin() {
  const input = new Request("http://fixture.invalid/v1/chat/completions", { method: "POST", body: "{}" })
  const init = await fetchInit(input)
  assert.equal(await fetchInit(input, init), init, "the installed backend reuses normalized Request options")
  return { config(config) {
    Object.values(config.provider ?? {}).forEach((provider) => {
      const transport = provider.options?.fetch ?? fetch
      provider.options = { ...provider.options, fetch: (input, init) => transport(new Request(input, init)) }
    })
  } }
}
