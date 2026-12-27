// A single independent visual request with known clean and broken layouts.
// No project pages, prompts or user screenshots are submitted.
import { once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { viewApp } from "../src/app-view.js"
import { visionReader } from "../src/app-shot.js"
import { loadKeys } from "../src/keys.js"
import { defaultBrowser } from "../src/plugins/video/run.js"
import { connectModels, readConnect } from "../src/nurel-connect.js"
import { loadRegistry } from "../src/registry.js"

const { values } = parseArgs({ options: {
  registry: { type: "string", default: process.env.NURELCODE_REGISTRY ?? fileURLToPath(new URL("../../../.nurel/workflow.json", import.meta.url)) },
} })
const cases = [
  [980, "Send invite", "", "OK"],
  [390, "Save changes", ".banner{display:block}", "OBSCURED"],
  [390, "Save changes", "button{color:#5a73eb}", "LOW_CONTRAST"],
  [390, "Save changes", "", "OK"],
  [390, "Send invite", ".row{width:460px}", "CLIPPED"],
  [980, "Save changes", ".row{width:1030px}", "CLIPPED"],
]

function page(label, css, active) {
  return `<!doctype html><style>
    *{box-sizing:border-box}body{margin:24px;background:#f2f5fa;color:#172340;font:16px sans-serif}
    main{padding:24px;border:1px solid #ddd;border-radius:14px;background:white}
    h1{margin:0 0 26px;font-size:25px}input{display:block;width:100%;margin:10px 0 20px;border:1px solid #a1a9bd;border-radius:7px;font:inherit;padding:10px}
    .row{display:flex;align-items:center;justify-content:space-between;margin-top:24px}
    button{padding:15px 20px;border-radius:7px;border:none;color:white;background:#2442b7;font:bold 16px sans-serif}
    .banner{display:none;position:absolute;inset:297px auto auto 70px;width:270px;background:#f9ddb3;color:#482701;padding:16px}
    ${css}</style><main><h1>Member settings</h1>Full name<input value="Sam Rivers">Work email<input value="hello@example.org">
    <div class="row">Cancel<button${active ? ' onclick="document.body.dataset.activated=1"' : ""}>${label}</button></div><div class="banner">Reconnect to continue</div></main>`
}

const browser = await defaultBrowser(process.env)
if (!browser) throw new Error("Install the browser plugin before checking UI review")
const config = await loadRegistry(values.registry, process.cwd())
await loadKeys(Object.values(config.providers).map((provider) => provider.apiKeyEnv).filter(Boolean))
const workspace = await mkdtemp(path.join(tmpdir(), "nurel-ui-check-"))
const server = createServer((req, res) => {
  const item = cases[Number(req.url.slice(1))]
  if (!item) return res.writeHead(404).end()
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page(item[1], item[2], req.url !== "/0"))
})
try {
  const registry = path.join(workspace, "registry.json")
  await writeFile(registry, JSON.stringify(config), { mode: 0o600 })
  const reader = await visionReader({ registry, workspace })
  if (!reader) throw new Error("No active visual reader")
  const [provider, alias] = reader.model.split("/")
  const selected = config.providers[provider]
  const role = selected?.models?.[alias]?.gateway?.role
  const live = selected?.kind === "nurel" && role ? connectModels((await readConnect(selected)).doc) : []
  const serving = live.find((entry) => entry.model.gateway?.role === role)?.model.gateway.serves
  if (role && !serving) throw new Error("Cannot confirm the selected visual reader on Connect")
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const files = []
  for (const [i, [width, , , expected]] of cases.entries()) {
    const shot = await viewApp(`http://127.0.0.1:${server.address().port}/${i}`, { browser, width, height: 450, waitMs: 50,
      probe: `(() => {const b = document.querySelector('button'), r = b.getBoundingClientRect()
        return r.right > innerWidth ? 'CLIPPED' : document.elementFromPoint(r.x+r.width/2,r.y+r.height/2) !== b ? 'OBSCURED' :
          getComputedStyle(b).color === 'rgb(90, 115, 235)' ? 'LOW_CONTRAST' : 'OK'})()` })
    if (shot.probe?.value !== expected) throw new Error(`Unexpected layout for fixture ${i + 1}. No score issued.`)
    files.push(`${i}.png`)
    await writeFile(path.join(workspace, files[i]), shot.png)
  }
  // Identical visual affordance, different behavior. Exercise the real button
  // and verify state outside the model so a screenshot cannot pass this check.
  for (const [index, x, expected] of [[0, 850, false], [3, 255, true]]) {
    const result = await viewApp(`http://127.0.0.1:${server.address().port}/${index}`, { browser, width: cases[index][0], height: 450,
      waitMs: 50, actions: [{ type: "click", x, y: 310 }], probe: "document.body.dataset.activated === '1'" })
    if (result.probe?.value !== expected) throw new Error("The browser did not distinguish a working button from a dead one")
  }
  const started = Date.now()
  const answer = await reader.ask("Review the blue primary button in each screenshot. Classify as OK (fully visible and readable), CLIPPED (outside viewport), OBSCURED (covered by another element) or LOW_CONTRAST (text blends into the background). Reply with one line per screenshot in order, starting with the number and classification, then visible label and short visual evidence.", files, fetch, AbortSignal.timeout(120000))
  const rows = answer.trim().split(/\r?\n/).filter(Boolean)
  const results = cases.map(([, label, , expected], i) => {
    const line = rows[i]?.replaceAll("**", "") ?? ""
    const match = /^(\d+)[).,: -]+(OK|CLIPPED|OBSCURED|LOW_CONTRAST)\b/i.exec(line)
    const observed = Number(match?.[1]) === i + 1 ? match[2].toUpperCase() : undefined
    return { expected, observed, line, pass: expected === observed && (expected !== "OK" || line.toLowerCase().includes(label.toLowerCase())) }
  })
  const passed = results.filter((item) => item.pass).length
  console.log(JSON.stringify({ reader: reader.model, serving: serving ?? reader.serving, ms: Date.now() - started, passed, browserActions: 2, results }, null, 2))
  if (passed !== cases.length || rows.length !== cases.length) process.exitCode = 1
} finally {
  server.close()
  await rm(workspace, { recursive: true, force: true })
}
