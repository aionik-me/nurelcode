// A model outage behind a nurel gateway in words: how each failure NurelCode hands the runtime as final
// begins (src/nurel-leases.js), which of them an error's text names, and how a wait for the model
// reads. Free of dependencies, so the request path and the views say the same.

/**
 * The start of each failure: an answer that broke off once it streamed, a failure of the engine that
 * had the request, a refusal no engine saw, a failure the gateway cannot place, a connection that
 * ended before any answer, and a gateway that could not be reached at all.
 */
export const GATEWAY_FAILED = Object.freeze({
  broken: "NurelCode: the answer from the nurel gateway broke off",
  engine: "NurelCode: the request reached a model behind the nurel gateway and failed there",
  refused: "NurelCode: the nurel gateway could not take this request",
  unplaced: "NurelCode: the nurel gateway cannot confirm whether a model received this request",
  unanswered: "NurelCode: the nurel gateway connection ended before a reply",
  unreachable: "NurelCode: the nurel gateway could not be reached",
})

// A direct provider's stalled reply uses the same recovery path without claiming a gateway saw it.
export const MODEL_BROKEN = "NurelCode: the model's answer broke off"

// The codes of a connection that never opened: refused, no route to the host or its network, no
// name for it, or no answer to the connect itself (Node's and the runtime's names). Nothing was sent.
// A TLS failure also comes before any request, but waiting does not mend it, so it is none of these.
const NO_CONNECTION = new Set(["ConnectionRefused", "FailedToOpenSocket", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"])

/**
 * Whether an error (a fetch's, through its causes) is a connection to a gateway that never opened:
 * the gateway, or the network to it, is down, and no request reached it.
 * @param {unknown} error
 */
export function cannotConnect(error) {
  return NO_CONNECTION.has(connectionCode(error))
}

/**
 * The code a failed connection names, through an error's causes: the first one that has a code
 * (ECONNRESET, say), or undefined.
 * @param {unknown} error
 */
export function connectionCode(error) {
  const seen = new Set()
  for (let cause = error; cause && typeof cause === "object" && !seen.has(cause); cause = cause.cause) {
    seen.add(cause)
    if (cause.code !== undefined) return cause.code
  }
}

/**
 * The failure an error's text names: { kind: broken | engine | refused | unplaced | unanswered | unreachable, code }
 * (code: the gateway's, when the failure names one), or undefined for any other text.
 * @param {string | null | undefined} text
 */
export function gatewayOutage(text) {
  const marker = typeof text === "string" ? [...Object.entries(GATEWAY_FAILED), ["broken", MODEL_BROKEN]].find(([, start]) => text.includes(start)) : undefined
  if (!marker) return
  const kind = marker[0]
  const named = /^ \(([a-z_]+)(?:, ([a-z0-9][a-z0-9._-]{0,47}))?\)/i.exec(text.slice(text.indexOf(marker[1]) + marker[1].length))
  const code = named?.[1]
  const point = code === "output_stall" ? / mid-reply while (.+?), so NurelCode stopped it/.exec(text)?.[1] : undefined
  return { kind, ...(code ? { code } : {}), ...(named?.[2] ? { engine: named[2] } : {}), ...(point ? { point } : {}) }
}

/**
 * The words a reply that stopped sending output mid-reply ends with (src/reply-lifetime.js): who sent
 * it (its model), how long it then sent nothing, and the point it stopped at ("writing a call to
 * write", "writing its answer", "thinking"), which gatewayOutage gives back as point.
 */
export const stalledWords = (who, seconds, point, gateway = true) => `${gateway ? GATEWAY_FAILED.broken : MODEL_BROKEN} (output_stall): ${who} sent no output for ${spokenSeconds(seconds)} mid-reply while ${point}, so NurelCode stopped it; that reply is lost, and a tool call it had not finished was not run.`

/**
 * A time in seconds as a failure NurelCode makes final writes it: "40 min", "1 h 5 min", "2 min 5 s".
 * No part has three digits, so none reads to the runtime as an HTTP status it sends a request again for
 * (src/engine retriedWords); a time past 99 days says only that.
 * @param {number} seconds
 */
export function spokenSeconds(seconds) {
  const whole = Math.max(0, Math.round(seconds))
  if (whole >= 100 * 86400) return "over 99 days"
  const parts = [[Math.floor(whole / 86400), "d"], [Math.floor(whole % 86400 / 3600), "h"], [Math.floor(whole % 3600 / 60), "min"], [whole % 60, "s"]].filter(([value]) => value)
  return parts.length ? parts.map(([value, unit]) => `${value} ${unit}`).join(" ") : "0 s"
}

/**
 * A wait for a model as every view says it: "waiting for @main · deepseek (unreachable since 12:29)",
 * or, when the gateway named another engine as the one that failed (outage.engine, as gatewayOutage
 * reads it), that one: "waiting for @main · deepseek: glm unreachable since 12:29". The word follows
 * the failure: an unanswered connection leaves delivery uncertain even when the model is healthy.
 */
export function waitingText(name, since, outage = {}) {
  const parts = waitingParts(name, since, outage)
  return parts.engine ? `${parts.status}: ${parts.reason}` : `${parts.status} (${parts.reason})`
}

/** waitingText in its parts: { status, reason, engine (the failed one, when not the one named) }. */
export function waitingParts(name, since, outage = {}) {
  const word = outage.kind === "unreachable" || outage.code === "unreachable" ? "unreachable" : "failing"
  const clock = new Date(since).toTimeString().slice(0, 5)
  if (outage.kind === "unanswered") return { status: `waiting for ${name}`, reason: `no gateway reply since ${clock}` }
  const engine = outage.engine && !String(name).split(/[\s·]+/).includes(outage.engine) ? outage.engine : undefined
  return { status: `waiting for ${name}`, reason: `${engine ? `${engine} ` : ""}${word} since ${clock}`, ...engine ? { engine } : {} }
}
