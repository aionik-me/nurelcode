import { createInterface } from "node:readline"
import { headers } from "../../src/endpoints.js"
import { loadKeys } from "../../src/keys.js"

// A running NurelCode process, as a host's serve or an attached UI is: it takes its providers' keys
// from the key store once, as a launch does, then at every line on stdin sends each provider a request
// with the headers all of its requests carry (src/endpoints.js headers). Each line it writes says,
// by provider, "sent" or why nothing was sent. Only provider addresses and key names are arguments.
const providers = JSON.parse(process.argv[2])
await loadKeys(providers.map((provider) => provider.apiKeyEnv))
process.stdout.write("ready\n")
for await (const line of createInterface({ input: process.stdin })) {
  if (!line) continue
  const outcomes = await Promise.all(providers.map((provider) => Promise.resolve().then(() => headers(provider))
    .then((sent) => fetch(`${provider.baseURL}/models`, { headers: sent })).then(() => "sent", (error) => error.message.split(":")[0])))
  process.stdout.write(`${JSON.stringify(outcomes)}\n`)
}
