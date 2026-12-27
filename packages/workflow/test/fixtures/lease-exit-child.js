import { connectFetch } from "../../src/nurel-leases.js"

// Takes a lease through the real request path, then exits at once without stopping a team, as
// quitting the terminal UI does; with "wait", says "leased" and runs on until a signal ends it. The
// gateway URL and registry come as arguments, the key in env.
const [url, registry, mode] = process.argv.slice(2)
const send = connectFetch(fetch, { registry, provider: "gw" })
const response = await send(`${url}/v1/chat/completions`, { method: "POST",
  headers: { authorization: `Bearer ${process.env.NUREL_TEST_KEY}`, "content-type": "application/json", "x-nurel-agent": "nurel", "x-session-affinity": "ses_exit" },
  body: JSON.stringify({ model: "@main", messages: [{ role: "user", content: "ok" }], stream: true }) })
await response.text()
if (mode !== "wait") process.exit(0)
setInterval(() => {}, 60000)
process.stdout.write("leased\n")
