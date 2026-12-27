import { extendLimits, thinkingMode } from "./thinking-continuity.js"

// How long a model's reply may take and stay quiet. A provider's requests have their bounds (the whole
// request, the wait between chunks). A reply a nurel gateway runs in extend mode (src/thinking-continuity.js)
// may think far longer than any other: up to the wall clock its contract grants, with a pause at each
// fold while the gateway's engine reads the continuation's prompt, when no comment arrives. Such a reply
// is read from the response itself (its X-Nurel-Thinking header, the budget, wall and answer
// X-Nurel-Thinking-Contract grants, the offer's progress_s from the connect thinking view), with no
// setting of the user's, and held to the contract's safety net (section 3.4) instead of its usual bound:
// no SSE byte at all for max(3 × progress_s, 180) s, the elapsed time past wall + 60 s, or the reasoning
// past budget + answer + 4096 tokens. This is the net and the launch-time bounds as numbers; the one
// owner that holds a request's reply to them, and that every other layer reads, is
// src/reply-lifetime.js. A library.

/** How often a gateway's progress comments come when its offer publishes no period: the contract's report.progress_s. */
export const PROGRESS_S = 15
const SILENCE_FLOOR_S = 180
const WALL_GRACE_S = 60
const BUDGET_GRACE = 4096
/** The most a hosted provider's whole streaming request may take (providerBounds): an hour. */
export const STREAM_CEILING_MS = 3600000

/**
 * How long an extend reply may send no SSE byte at all before it counts as hung, in ms: max(3 × progress_s, 180) s.
 * Any other reply of the gateway may go as long without model output once it began answering (src/nurel-leases.js).
 */
export const silenceMs = (progress = PROGRESS_S) => Math.max(3 * progress, SILENCE_FLOOR_S) * 1000

/**
 * The safety net a reply is held to while its gateway runs it in extend (its X-Nurel-Thinking response
 * header says so, whether NurelCode asked for extend or an operator's default runs it), or undefined
 * for any other reply: silenceMs for the offer's progress period (progress_s), and, where
 * X-Nurel-Thinking-Contract or else fallback (the offer's limits, offerLimits) gives the budget and the
 * wall, limits ({ budget, wall, answer }), wallMs (wall + 60 s) and tokens (budget + answer + 4096).
 */
export function extendNet(headers, fallback, progress = PROGRESS_S) {
  if (thinkingMode(headers) !== "extend") return
  const limits = extendLimits(headers, fallback)
  return { silenceMs: silenceMs(progress), ...limits ? { limits, wallMs: (limits.wall + WALL_GRACE_S) * 1000, tokens: limits.budget + limits.answer + BUDGET_GRACE } : {} }
}

/**
 * The limits an offer's thinking view (a registry model's gateway.thinking) gives a reply whose contract
 * header names none: what a request without its own header gets (its defaults, else its ceilings), and
 * the answer reserve. Undefined without a view.
 */
export function offerLimits(view) {
  if (!view) return
  return Object.fromEntries(Object.entries({ budget: view.defaults?.budget ?? view.ceilings?.budget, wall: view.defaults?.wall ?? view.ceilings?.wall, answer: view.ceilings?.answer })
    .filter(([, value]) => value !== undefined))
}

/**
 * The bounds a provider's requests run under (src/config.js gives the runtime them): bound, its own (its
 * timeoutMs, else 30 minutes where a local server's first prefill can take minutes, else 3); whole, the
 * whole request's; between, the wait between chunks. For a nurel gateway the whole request adds the
 * longest wall clock its offers publish and the minute of grace after it, and the wait between chunks is
 * never shorter than the longest no-byte bound its offers' progress periods give (the contract's default
 * period for an offer that publishes none), so a fold's silent prompt reading is no hung stream. A local
 * server (Ollama, llama.cpp) has its bound for both. A hosted one (OpenRouter, another API) streams its
 * replies, so its bound is the wait for headers and between chunks, which ends a stalled reply, and the
 * whole request has only a generous ceiling (at least STREAM_CEILING_MS): a healthy reply still
 * streaming at its bound is never cut off (ceiling: for a test, in place of STREAM_CEILING_MS).
 */
export function providerBounds(provider, ceiling = STREAM_CEILING_MS) {
  const local = provider.kind === "ollama" || provider.contextSource === "llama.cpp"
  const bound = provider.timeoutMs ?? (local ? 1800000 : 180000)
  if (local) return { bound, whole: bound, between: bound }
  if (provider.kind !== "nurel") return { bound, whole: Math.max(bound, ceiling), between: bound }
  const views = Object.values(provider.models ?? {}).map((model) => model.gateway?.thinking).filter(Boolean)
  return { bound, whole: bound + Math.max(0, ...views.map((view) => ((view.ceilings?.wall ?? view.defaults?.wall ?? 0) + WALL_GRACE_S) * 1000)),
    between: Math.max(bound, silenceMs(), ...views.map((view) => silenceMs(view.progress))) }
}
