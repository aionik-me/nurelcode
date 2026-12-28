import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { networkInterfaces } from "node:os"
import { isIPv4 } from "node:net"
import { localWSL, windowsAction } from "../wsl-desktop.js"
import { windowsPhone } from "./windows-phone.js"
import { shareAddresses } from "../lan-share.js"
import { mobileValid, runningHosts } from "../host.js"
import { mobileServer } from "./server.js"
import { inviteQR } from "./qr.js"

// Service sharing can also suggest tunnels, containers and public SSH endpoints.
// Phone invitations are restricted to ZeroTier or a private Wi-Fi/Ethernet subnet.
export function phoneNetworks(interfaces = networkInterfaces(), route) {
  return shareAddresses({}, interfaces, route).flatMap(({ name, address }) => {
    const entry = interfaces[name].find(item => item.address === address)
    const mask = !entry.cidr && isIPv4(entry.netmask ?? "") && entry.netmask.split(".").map(value => Number(value).toString(2).padStart(8, "0")).join("")
    const cidr = entry.cidr ?? (mask && /^1+0*$/.test(mask) ? address + "/" + (mask.lastIndexOf("1") + 1) : undefined)
    if (!cidr?.startsWith(address + "/") || !/^\d{1,2}$/.test(cidr.slice(address.length + 1))) return []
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

// Under NAT eth0 is the virtual switch, not an invitation address. In
// mirrored mode prefer a directly bound interface when the subnet matches.
export function windowsNetworks(local, adapters) {
  const networks = local.filter(item => item.kind === "ZeroTier")
  for (const item of adapters) {
    if (!item || typeof item.name !== "string" || !isIPv4(item.address ?? "") || !Number.isInteger(item.bits)) continue
    const name = item.overlay === true ? "zt0" : "eth0"
    const [match] = phoneNetworks({ [name]: [{ family: "IPv4", address: item.address, cidr: item.address + "/" + item.bits }] })
    if (!match || networks.some(row => row.address === match.address)) continue
    const direct = local.find(row => row.cidr === match.cidr && row.kind === match.kind)
    const label = "Windows · " + item.name.replace(/\p{C}/gu, "").slice(0, 70)
    networks.push(direct ? { ...direct, label } : { ...match, name: label, windows: true })
  }
  return networks.sort((a, b) => Number(a.kind === "LAN") - Number(b.kind === "LAN"))
}

// macOS assigns enN to both wired and wireless hardware. Keep the device
// name for revalidation even when the optional display name is unavailable.
export function macPhoneNetworks(local, ports) {
  const labels = new Map([...ports.matchAll(/^Hardware Port: (.+)\r?\nDevice: (en\d+)\r?$/gm)]
    .map(([, port, device]) => [device, port.replace(/\p{C}/gu, "").trim().slice(0, 70)]))
  return local.map(row => labels.get(row.name) ? { ...row, label: labels.get(row.name) + " · " + row.name } : row)
}

export async function discoverPhoneNetworks(route) {
  const local = phoneNetworks(networkInterfaces(), route)
  if (process.platform === "darwin" && local.some(row => row.kind === "LAN")) {
    const ports = await promisify(execFile)("/usr/sbin/networksetup", ["-listallhardwareports"], { timeout: 1500 }).catch(() => undefined)
    return macPhoneNetworks(local, ports?.stdout ?? "")
  }
  if (!localWSL()) return local.map(row => /^wl/.test(row.name) ? { ...row, label: "Wi-Fi · " + row.name } : row)
  const rows = await windowsAction("networks").then(JSON.parse).catch(() => undefined)
  if (Array.isArray(rows)) return windowsNetworks(local, rows)
  if (local.some(item => item.kind === "ZeroTier")) return windowsNetworks(local, [])
  throw new Error("Cannot read Windows adapters. Check WSL interoperability and PowerShell, then run /phone.")
}

export async function phoneProjects() {
  return (await runningHosts()).map((item) => item.workspace)
}

export async function pairPhone(workspace, choice, changed) {
  const record = (await runningHosts()).find((item) => item.workspace === workspace)
  if (!record) throw new Error("Open this project with nurelcode host start, then run /phone again.")
  const address = choice.address
  const network = address === "127.0.0.1" ? undefined : (await discoverPhoneNetworks()).find((item) => item.address === address && item.name === choice.name && item.cidr === choice.cidr && item.kind === choice.kind && item.windows === choice.windows)
  if (!network && address !== "127.0.0.1") throw new Error("Network changed. Check Wi-Fi, Ethernet or ZeroTier and reopen /phone.")
  const cidr = network && !network.windows ? network.cidr : "127.0.0.1/32"
  const bridge = await mobileServer({ record, phone: cidr, relay: network?.windows ? windowsPhone.bind(null, network) : undefined, changed, valid: mobileValid(record) })
  const invite = bridge.url + "#" + bridge.code
  return { ...bridge, workspace, address, kind: network?.kind, invite, qr: network ? inviteQR(invite) : undefined }
}
