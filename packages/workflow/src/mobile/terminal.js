// Run with the launcher's Node. The terminal runtime cannot load the host's Node APIs.
import { createInterface } from "node:readline"
import { defaultInterface, readFirewall } from "../lan-share.js"
import { discoverPhoneNetworks, pairPhone, phoneProjects } from "./phone.js"

const emit = (event) => process.stdout.write(JSON.stringify(event) + "\n")
const lines = createInterface({ input: process.stdin })
let bridge
lines.once("close", () => bridge?.stop())
process.stdout.on("error", () => lines.close())

async function serve() {
  const [projects, route, firewall] = await Promise.all([phoneProjects(), defaultInterface(), readFirewall()])
  const blocked = firewall?.blocks === "all"
  emit({ type: "choose", blocked, projects, networks: await discoverPhoneNetworks(route) })
  for await (const line of lines) {
    const input = JSON.parse(line)
    if (bridge) {
      if (bridge.approve(input.number)) emit({ type: "approved" })
      continue
    }
    bridge = await pairPhone(input.workspace, input.network, (status) => emit({ type: status }))
    bridge.server.once("close", () => {
      lines.close()
      process.stdin.destroy()
    })
    if (process.stdin.readableEnded || process.stdin.destroyed) return bridge.stop()
    emit({ type: "waiting", blocked, workspace: bridge.workspace, address: bridge.address, kind: bridge.kind, invite: bridge.invite, qr: bridge.qr, cutoff: bridge.cutoff })
  }
}

serve().catch((error) => {
  emit({ type: "error", message: error.message })
  lines.close()
  process.stdin.destroy()
})
