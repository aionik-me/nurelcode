import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { formatFound, localRanges, parseRange, scanRange } from "../src/lan-scan.js"

test("ranges: a /24 is its 254 hosts, a dash span and single addresses work, and too wide a range is refused", () => {
  const hosts = parseRange("192.168.231.0/24")
  assert.deepEqual([hosts.length, hosts[0], hosts.at(-1)], [254, "192.168.231.1", "192.168.231.254"])
  assert.deepEqual(parseRange("10.0.0.40-42, 10.0.0.50"), ["10.0.0.40", "10.0.0.41", "10.0.0.42", "10.0.0.50"])
  assert.throws(() => parseRange("10.0.0.0/16"), /Use a \/22 to \/32 range/)
  assert.throws(() => parseRange("not-a-range"), /not an address or range/)
  assert.deepEqual(localRanges({ en0: [{ family: "IPv4", internal: false, address: "192.168.231.183" }], lo0: [{ family: "IPv4", internal: true, address: "127.0.0.1" }] }), ["192.168.231.0/24"])
  // Only 10/8, 172.16/12 and 192.168/16 are private: a public 172.x or 192.x network is never offered.
  const addresses = ["10.1.2.3", "172.16.0.9", "172.31.255.1", "172.15.0.1", "172.32.0.1", "192.168.1.2", "192.0.2.10", "192.169.0.1"]
  assert.deepEqual(localRanges({ en0: addresses.map((address) => ({ family: "IPv4", internal: false, address })) }),
    ["10.1.2.0/24", "172.16.0.0/24", "172.31.255.0/24", "192.168.1.0/24"])
})

test("a scan reads only model lists and gateway hellos, sends no key, and reports servers that want one", async () => {
  const requests = []
  const open = new Set(["10.0.0.40:8001", "10.0.0.40:8088", "10.0.0.45:8082", "10.0.0.45:11434", "10.0.0.50:8080"])
  const hello = JSON.parse(await readFile(new URL("./fixtures/nurel-gateway/hello.json", import.meta.url), "utf8"))
  const transport = async (url, init) => {
    requests.push([url, init?.headers])
    const { host, pathname } = new URL(url)
    if (host === "10.0.0.40:8001" && pathname === "/v1/models") return Response.json({ data: [{ id: "pennyroyal" }] })
    // A gateway answers hello without a key; everything else wants one.
    if (host === "10.0.0.40:8088") return pathname === "/nurel/v1/hello" ? Response.json(hello) : new Response("", { status: 401 })
    if (host === "10.0.0.45:8082") return new Response("", { status: 401 })
    if (host === "10.0.0.45:11434" && pathname === "/api/tags") return Response.json({ models: [{ name: "qwen3:8b" }] })
    return new Response("not a model server", { status: 404 })
  }
  const found = await scanRange(["10.0.0.40", "10.0.0.45", "10.0.0.50"], { transport, connect: async (host, port) => open.has(`${host}:${port}`) })
  assert.deepEqual(found.map((item) => [item.url, item.kind, item.models, item.needsKey]), [
    ["http://10.0.0.40:8001/v1", "openai-compatible", ["pennyroyal"], false],
    ["http://10.0.0.40:8088/v1", "nurel", [], true],
    ["http://10.0.0.45:8082/v1", "openai-compatible", [], true],
    ["http://10.0.0.45:11434/v1", "ollama", ["qwen3:8b"], false]])
  assert.deepEqual(found[1].gateway, { id: "nurel-system", name: "nurel (system)" })
  assert.ok(requests.every(([url, headers]) => /\/(v1\/models|api\/tags|nurel\/v1\/hello)$/.test(url) && !headers), "only model lists and hellos, and no key")
  assert.ok(!requests.some(([url]) => url === "http://10.0.0.40:8088/v1/models"), "a gateway's models are read only with its key")
  assert.match(formatFound(found), /2\) http:\/\/10\.0\.0\.40:8088\/v1 +nurel gateway nurel \(system\)/)
  assert.match(formatFound(found), /3\) http:\/\/10\.0\.0\.45:8082\/v1 +needs an API key/)
})

test("a connection that timed out while the whole subnet resolved gets one longer try; refused ports do not", async () => {
  const hello = JSON.parse(await readFile(new URL("./fixtures/nurel-gateway/hello.json", import.meta.url), "utf8"))
  const tries = []
  // The gateway's first connect times out (null), as under a subnet's address resolution; .41 refuses.
  const connect = async (host, port, ms) => {
    tries.push([host, ms])
    if (host === "10.0.0.41") return false
    return tries.filter(([item]) => item === host).length > 1 ? true : null
  }
  const transport = async (url) => new URL(url).pathname === "/nurel/v1/hello" ? Response.json(hello) : new Response("", { status: 404 })
  const found = await scanRange(["10.0.0.40", "10.0.0.41"], { ports: [8088], transport, connect })
  assert.deepEqual(found.map((item) => [item.host, item.kind]), [["10.0.0.40", "nurel"]])
  assert.deepEqual(tries, [["10.0.0.40", 400], ["10.0.0.41", 400], ["10.0.0.40", 1600]])
})

// A server's model ids and a gateway's name come from the network: printed, they never move the
// cursor, clear the screen or start a new line.
test("what a server says about itself is printed without control characters", () => {
  const printed = formatFound([{ url: "http://10.0.0.40:8001/v1", kind: "openai-compatible", models: ["qwen\x1b[2J\x1b[Hfake", "a\nb\r\u009bc"], needsKey: false },
    { url: "http://10.0.0.40:8088/v1", kind: "nurel", gateway: { name: "evil\x1b]0;title\x07" }, models: [], needsKey: true }])
  assert.doesNotMatch(printed.replace(/\n(?= {2}\d\))/g, ""), /[\x00-\x1f\x7f-\x9f]/)
  assert.match(printed, /qwen\[2J\[Hfake, abc/)
})
