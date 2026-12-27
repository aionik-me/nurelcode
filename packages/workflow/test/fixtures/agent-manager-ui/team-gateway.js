import { existsSync, readFileSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { fakeGateway, changed, gatewayRegistry } from "../nurel-gateway.js"

// The nurel gateway the team-setup and connect-roles checks set up and launch against: the connect
// kit's sample with pennyroyal down, so @main and @coder answer with qwen36 and @reviewer with
// ornith, as a user's gateway did. A role choice changes the document it serves. It prints its URL,
// then serves until its process is stopped. Given a file, it first writes a registry there set up on
// it as connect leaves one: main on @main, two coders on @coder, code-review on @reviewer. The key
// it takes is made up (fixtures/nurel-gateway.js). Given a second file, the operator's change the
// check writes there ({ rev, roles }: the document's new rev and the chains of the roles it moved)
// is served over the document, as the gateway's operator moving a role to another model; given a
// third, each chat request's body is appended there. Every chat reply reports a prompt of 191,100
// tokens, so a context's window shows in its share.
const doc = changed({ pennyroyal: { state: "offline" } })
const operator = process.argv[3]
const served = () => {
  if (!operator || !existsSync(operator)) return doc
  const change = JSON.parse(readFileSync(operator, "utf8"))
  return { ...doc, rev: change.rev, roles: { ...doc.roles, ...change.roles } }
}
// @video's engines, a role of the key's own apart from the chat models (Connect roles orders them).
const video = [{ model: "ltx-2.5", inputs: { first_frame: true }, seconds: { auto: true }, state: "ready" },
  { model: "fasth3", inputs: { first_frame: true, last_frame: true, references: { images: 9 } }, seconds: { auto: false, default: "5.17" }, state: "ready" }]
const gateway = await fakeGateway({ after() {} }, { doc: served,
  usage: { prompt_tokens: 191100, completion_tokens: 2 }, log: process.argv[4], video })
if (process.argv[2]) {
  const registry = await gatewayRegistry(doc)
  await writeFile(process.argv[2], `${JSON.stringify({ ...registry, providers: { ...registry.providers, nurel: { ...registry.providers.nurel, baseURL: `${gateway.url}/v1` } } }, null, 2)}\n`, { mode: 0o600 })
}
process.stdout.write(`${gateway.url}\n`)
