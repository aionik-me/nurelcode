import http from "node:http"
import { setTimeout } from "node:timers/promises"
import { startGallery } from "../../src/gallery-server.js"

const gallery = await startGallery({ workspace: process.argv[3] })
const probes = {
  async close() {
    const first = gallery.close()
    const second = gallery.close()
    await first
    // The UI's confirmed-share continuation runs in a later turn.
    await setTimeout(0)
    const lateShare = await gallery.share("127.0.0.1").then((share) => ({ port: share.port }), (error) => ({ error: error.message }))
    return { sameClose: first === second && first === gallery.close(), lateShare, localAfterClose: await request(gallery.port) }
  },
  async failure() {
    // TEST-NET-1 is not a local interface. No packets are sent there: this is a failed bind.
    const first = gallery.share("192.0.2.1").then((share) => ({ port: share.port }), (error) => ({ error: error.code }))
    const stopped = gallery.unshare()
    const next = gallery.share("127.0.0.1")
    const failed = await first
    await stopped
    const share = await next
    const beforeClose = await request(share.port, new URL(share.url).search)
    const sameShare = (await gallery.share("127.0.0.1")).port === share.port
    await gallery.close()
    return { first: failed, beforeClose, sameShare, afterClose: await request(share.port) }
  },
  async pending() {
    const first = gallery.share("127.0.0.1")
    const stopped = gallery.unshare()
    const next = gallery.share("127.0.0.1")
    const closed = gallery.close()
    const results = await Promise.allSettled([first, next, stopped, closed])
    return { shares: results.slice(0, 2).map((result) => result.status), unshare: results[2].status, close: results[3].status,
      localAfterClose: await request(gallery.port) }
  },
}
const result = await probes[process.argv[2]]().catch((error) => ({ probeError: error.stack }))
await gallery.close()
// A regression may have lost a server handle. The parent's assertions use the actual HTTP/error
// results, not this exit status; exiting the owned fixture also reaps an untracked listener.
process.stdout.write(JSON.stringify(result), () => process.exit(result.probeError ? 1 : 0))

// A share answers its own token, the loopback listener the gallery's.
function request(port, search = `?t=${gallery.token}`) {
  return new Promise((resolve) => {
    const sent = http.get({ host: "127.0.0.1", port, path: `/${search}`, headers: { host: `127.0.0.1:${port}` }, agent: false }, (response) => {
      response.resume()
      response.once("end", () => resolve({ status: response.statusCode }))
    })
    sent.once("error", (error) => resolve({ error: error.code }))
    sent.setTimeout(2000, () => sent.destroy(new Error("Gallery probe request timed out")))
  })
}
