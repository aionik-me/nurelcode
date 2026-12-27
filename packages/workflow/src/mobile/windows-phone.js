import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { windowsShell } from "../wsl-desktop.js"

// Windows owns the physical NIC under WSL NAT. Bind only the selected address,
// check every peer, and keep the listener alive only while the parent holds stdin.
// No system port forwarding, firewall changes, or routing to the runtime.
export const windowsRelay = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Net;
using System.Net.Sockets;
using System.Threading;
using System.Threading.Tasks;
public static class PhoneLink {
  static SemaphoreSlim slots = new SemaphoreSlim(32);
  static uint Number(IPAddress ip) {
    return (uint)IPAddress.NetworkToHostOrder(BitConverter.ToInt32(ip.GetAddressBytes(), 0));
  }
  static async Task Copy(TcpClient peer, int port) {
    using (peer)
    using (var target = new TcpClient()) {
      try {
        await target.ConnectAsync(IPAddress.Loopback, port);
        var a = peer.GetStream();
        var b = target.GetStream();
        await Task.WhenAny(a.CopyToAsync(b), b.CopyToAsync(a));
      } catch (Exception) { }
      finally { slots.Release(); }
    }
  }
  public static void Run(string address, int bits, int port) {
    var ip = IPAddress.Parse(address);
    uint mask = uint.MaxValue << (32-bits);
    var server = new TcpListener(ip, 0);
    server.ExclusiveAddressUse = true;
    server.Start(32);
    Console.WriteLine(((IPEndPoint)server.LocalEndpoint).Port);
    var stopping = new CancellationTokenSource();
    Task.Run(async () => {
      try {
        while (true) {
          var peer = await server.AcceptTcpClientAsync();
          var remote = ((IPEndPoint)peer.Client.RemoteEndPoint).Address;
          if (((Number(ip) ^ Number(remote)) & mask) != 0 || !slots.Wait(0)) {
            peer.Close();
            continue;
          }
          var transfer = Copy(peer, port);
          GC.KeepAlive(transfer);
        }
      } catch (Exception) { if (!stopping.IsCancellationRequested) Environment.Exit(1); }
    });
    Console.ReadLine();
    stopping.Cancel();
    server.Stop();
  }
}
'@
$cfg = [Console]::ReadLine() | ConvertFrom-Json
$probe = [Net.HttpWebRequest]::Create("http://127.0.0.1:$($cfg.port)/nurel-phone-probe")
$probe.Proxy = $null
$probe.AllowAutoRedirect = $false
$probe.Timeout = 3000
$response = $probe.GetResponse()
try {
  if ($response.Headers['X-Nurel-Bridge'] -ne $cfg.proof) { throw 'Unverified WSL listener' }
} finally { $response.Close() }
[PhoneLink]::Run($cfg.address, $cfg.bits, $cfg.port)
`

export async function windowsPhone(network, port, proof, stop) {
  const child = spawn(windowsShell, ["-NoLogo", "-NonInteractive", "-NoProfile", "-EncodedCommand",
    Buffer.from(windowsRelay, "utf16le").toString("base64")], { cwd: "/", stdio: ["pipe", "pipe", "ignore"] })
  const lines = createInterface({ input: child.stdout })
  const close = () => child.stdin.end()
  child.once("error", () => lines.close())
  child.once("exit", stop)
  child.stdin.on("error", () => lines.close())
  const timeout = setTimeout(() => lines.close(), 15000)
  try {
    const ready = lines[Symbol.asyncIterator]().next()
    child.stdin.write(JSON.stringify({ port, proof, address: network.address, bits: Number(network.cidr.split("/")[1]) }) + "\n")
    const external = Number((await ready).value)
    if (!Number.isInteger(external) || external < 1 || external > 65535 || child.exitCode !== null)
      throw new Error("Windows could not reach the WSL phone link. Check localhost forwarding and PowerShell, then reopen /phone.")
    return { origin: `http://${network.address}:${external}`, close }
  } catch (error) {
    close()
    throw error
  } finally {
    clearTimeout(timeout)
    lines.close()
  }
}
