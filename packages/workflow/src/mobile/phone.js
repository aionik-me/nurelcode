import { networkInterfaces } from "node:os"
import { shareAddresses } from "../lan-share.js"
import { mobileValid, runningHosts } from "../host.js"
import { mobileServer } from "./server.js"
import { inviteQR } from "./qr.js"

// Service sharing can also suggest tunnels, containers and public SSH endpoints.
// Phone invitations are restricted to ZeroTier or a private Wi-Fi/Ethernet subnet.
export function phoneNetworks(interfaces = networkInterfaces(), route) {
  return shareAddresses({}, interfaces, route).flatMap(({ name, address }) => {
    const cidr = interfaces[name].find((entry) => entry.address === address)?.cidr
    if (!cidr?.startsWith(address + "/")) return []
    const bits = Number(cidr.split("/")[1])
    if (!Number.isInteger(bits) || bits < 1 || bits > 32) return []
    if (/^(zt[a-z0-9]+|feth\d+)$/.test(name)) return [{ name, address, cidr, kind: "ZeroTier" }]
    if (!/^(?:en[a-z0-9]+|eth\d+|wl[a-z0-9]+|Wi-Fi(?: \d+)?|Ethernet(?: \d+)?)$/i.test(name)) return []
    // shareAddresses already filtered out public IPv4. Reject CGNAT and masks
    // extending outside the private block, and skip host-only routes.
    const minimum = address.startsWith("10.") ? 8 : address.startsWith("172.") ? 12 : address.startsWith("192.168.") ? 16 : Infinity
    return bits >= minimum && bits < 32 ? [{ name, address, cidr, kind: "LAN" }] : []
  }).sort((a, b) => Number(a.kind === "LAN") - Number(b.kind === "LAN"))
}

export async function phoneProjects() {
  return (await runningHosts()).map((item) => item.workspace)
}

export async function pairPhone(workspace, choice, changed) {
  const record = (await runningHosts()).find((item) => item.workspace === workspace)
  if (!record) throw new Error("Open this project with nurelcode host start, then run /phone again.")
  const address = choice.address
  const network = phoneNetworks().find((item) => item.address === address && item.name === choice.name && item.cidr === choice.cidr && item.kind === choice.kind)
  if (!network && address !== "127.0.0.1") throw new Error("Network changed. Check Wi-Fi, Ethernet or ZeroTier and reopen /phone.")
  const cidr = network?.cidr ?? "127.0.0.1/32"
  const bridge = await mobileServer({ record, phone: cidr, changed, valid: mobileValid(record) })
  const invite = bridge.url + "#" + bridge.code
  return { ...bridge, workspace, address, kind: network?.kind, invite, qr: network ? inviteQR(invite) : undefined }
}
