import { createHash } from "node:crypto"
import { documentKey, readCapacity, roleServing } from "./nurel-connect.js"

const PERIOD = 5000
const reasons = new Set(["reserve", "unavailable", "busy", "queue", "cold_prefill", "decode"])
const count = (n) => Number.isSafeInteger(n) && n >= 0

// Live suggestions are not permits. An old gateway, a pool, or malformed telemetry
// leaves the ordinary scheduler and the gateway's placement rules in charge.
function offer(model) {
  const cap = model?.capacity
  if (cap?.mode !== "shadow" || !reasons.has(cap.reason) || ![cap.in_use, cap.waiting, cap.background_starts].every(count)) return
  const starts = model.state === "ready" && !cap.waiting && !["busy", "unavailable"].includes(cap.reason) ? cap.background_starts : 0
  return { ...cap, starts }
}

export function capacitySummary(id, doc) {
  const metric = (value, unit) => Number.isFinite(value) && value >= 0 ? value + unit : "unknown"
  const rows = doc.models.flatMap((model) => {
    if (!model?.alias || typeof model.alias !== "string" || /\p{C}/u.test(model.alias)) return []
    const cap = offer(model)
    if (!cap) return [model.alias + " · capacity unknown"]
    return [[model.alias, cap.starts + " background starts", cap.reason, cap.in_use + " in use", cap.waiting + " waiting",
      "queue p95 " + metric(cap.queue_p95_ms, " ms"),
      ...(Number.isFinite(cap.prefill_p50_ms) && cap.prefill_p50_ms >= 0 ? ["prompt processing p50 " + metric(cap.prefill_p50_ms, " ms")] : []),
      "first token p50/p95 " + metric(cap.ttft_p50_ms, " ms") + "/" + metric(cap.ttft_p95_ms, " ms"),
      "decode " + metric(cap.decode_tps_p50, " tokens/s"), "cache " + (Number.isFinite(cap.cached_fraction) ? Math.round(cap.cached_fraction * 100) + "%" : "unknown"),
      metric(cap.samples, " samples")].join(" · ")]
  })
  return [id + " · advisory capacity · aliases may share a backend", ...rows].join("\n")
}

// One reader per supervisor, shared by all team schedulers. Never hold a team lock
// while reading Connect. Cancelling one waiter must not cancel another's read.
export function capacityReader({ env = process.env, transport = fetch, now = Date.now } = {}) {
  const views = new Map()
  return async (provider, modelID, signal) => {
    signal?.throwIfAborted()
    const key = documentKey(provider, env)
    const at = now()
    const prior = views.get(key)
    const view = prior && at >= prior.at && at < prior.until ? prior : { at, until: at + PERIOD, spent: 0 }
    if (view !== prior) {
      views.delete(key)
      views.set(key, view)
      if (views.size > 128) views.delete(views.keys().next().value)
      view.read = readCapacity(provider, env, transport).catch(() => undefined)
    }
    const doc = signal ? await new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener("abort", abort, { once: true })
      view.read.then((value) => {
        signal.removeEventListener("abort", abort)
        resolve(value)
      })
    }) : await view.read
    signal?.throwIfAborted()
    if (!doc || now() < view.at || view.until <= now() || provider.gateway?.id && doc.gateway?.id !== provider.gateway.id) return
    const model = modelID.startsWith("@") ? roleServing(doc, modelID.slice(1)) : doc.models.find((item) => item?.alias === modelID)
    const cap = offer(model)
    if (!cap) return
    // Aliases are not engine identities. Only split a fully identified snapshot.
    // Older gateways and mixed deployments retain a single conservative allowance.
    view.backends ??= doc.models.every((item) => !item?.capacity || typeof item.capacity.backend_id === "string"
      && /^[A-Za-z0-9_.:-]{1,128}$/.test(item.capacity.backend_id)) ? new Map() : false
    const backend = view.backends ? cap.backend_id : undefined
    if (backend && !view.backends.has(backend)) view.backends.set(backend, { at: view.at, until: view.until, spent: 0, backend })
    // Match continuations only for the same account, role and serving model.
    const route = typeof model.alias === "string" && model.alias
      ? createHash("sha256").update(JSON.stringify([key, modelID, model.alias, backend])).digest("hex") : undefined
    return { route, view: backend ? view.backends.get(backend) : view, starts: cap.starts, reason: cap.reason }
  }
}

export const gatewayCapacity = capacityReader()
