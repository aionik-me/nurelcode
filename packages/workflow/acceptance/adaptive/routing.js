import { isDeepStrictEqual } from "node:util"
import { c1, requireFact } from "./contract.js"

const efforts = ["off", "low", "medium", "high", "xhigh"]

export function checkSnapshot(packet) {
  const job = packet.job
  const snapshot = packet.snapshot
  const doc = snapshot.doc
  requireFact(isDeepStrictEqual(packet.current, job.scope), "scope_changed")
  requireFact(doc.gateway.id === job.scope.gateway && doc.user.name === job.scope.user &&
    snapshot.partition === job.scope.partition && doc.user.scopes.includes("infer"), "account_changed")
  requireFact(doc.user.limits?.max_streams !== 0, "account_unavailable")
  requireFact(!snapshot.changed && snapshot.refreshed_ms <= packet.elapsed_ms && packet.elapsed_ms - snapshot.refreshed_ms < doc.refresh.max_age_s * 1000, "refresh_connect")
  requireFact(new Set(packet.profiles.map((p) => p.profile)).size === packet.profiles.length, "ambiguous_profile")
  requireFact(job.start_us <= job.end_us, "invalid_interval")
  requireFact(new Set(job.checks).size === job.checks.length, "duplicate_check")
  requireFact(Boolean(job.history_images) === Boolean(job.history_image_tokens), "history_missing")
  requireFact(job.lane !== "code" || !job.history_images, "unexpected_media")
  requireFact(packet.elapsed_ms < job.budget.duration_ms, "deadline")
}

function choose(packet, calls, feedback) {
  const policy = packet.policy
  const role = policy.primary.startsWith("@")
  const route = role ? packet.snapshot.doc.roles[policy.primary.slice(1)]?.[0] : policy.primary
  requireFact(route, "missing_role")
  const first = packet.profiles.find((p) => p.profile === policy.initial_profile)
  requireFact(first?.alias === route, "role_or_pin_changed")
  if (!calls) return first
  requireFact(policy.retry !== "never", "retry_disabled")
  if (policy.retry === "same" || policy.retry === "selective" && !feedback.some((row) => policy.escalate_on.includes(row.reason))) return first
  const next = packet.profiles.find((p) => p.profile === policy.escalation_profile)
  requireFact(next && next !== first, "no_specialist")
  if (next.alias !== first.alias) requireFact(role, "pinned_model")
  if (next.alias === first.alias) requireFact(efforts.indexOf(next.requested) > efforts.indexOf(first.requested)
    && isDeepStrictEqual(next.identity, first.identity) && next.effective !== first.effective, "invalid_effort_escalation")
  return next
}

// The role's combined flags are display hints. Only a single qualified offer can
// satisfy a particular call, including its dialect, encoder and remaining budget.
export function planCall(packet, state) {
  const job = packet.job
  const snapshot = packet.snapshot
  const dialect = job.dialect
  requireFact(state.calls < job.budget.calls, "call_budget")
  const profile = choose(packet, state.calls, state.feedback)
  requireFact(profile.enabled && profile.direct, "unqualified_route")
  requireFact(["user", "gateway", "partition"].every((key) => profile[key] === job.scope[key]), "profile_scope")
  requireFact(profile.identity.alias === profile.alias, "profile_alias")
  requireFact(profile.rev === snapshot.doc.rev && profile.etag === snapshot.etag, "stale_profile")
  const matches = snapshot.doc.models.filter((model) => model.alias === profile.alias)
  requireFact(matches.length === 1, "offer_missing")
  const offer = matches[0]
  requireFact(["ready", "busy"].includes(offer.state), "offer_unavailable")
  requireFact(profile.dialect === dialect && Object.hasOwn(snapshot.doc.endpoints, dialect) && offer.dialects.includes(dialect), "unsupported_dialect")
  requireFact(profile.lanes.includes(job.lane) && offer.caps.tools, "unsupported_lane")
  requireFact(profile.identity.adapter === "base" || /^[a-f0-9]{64}$/.test(profile.identity.adapter_revision), "adapter_unpinned")
  const reasoning = offer.caps.reasoning
  requireFact(reasoning?.source === "config" && reasoning.efforts?.includes(profile.effective) && Array.isArray(reasoning.off), "unconfirmed_effort")
  requireFact(reasoning.off.includes(profile.effective) === (profile.requested === "off"), "thinking_flip")
  requireFact(offer.context?.window > 0 && offer.context.max_output > 0, "unknown_context")
  const window = Math.min(offer.context.window, profile.lease?.window ?? Infinity)
  const output = Math.min(offer.context.max_output, profile.lease?.max_output ?? Infinity)
  const images = state.observation?.views ?? []
  const count = job.history_images + images.length
  const imageTokens = images.reduce((sum, view) => sum + view.tokens, job.history_image_tokens)
  if (job.lane !== "code") {
    requireFact(profile.encoder_manifest === job.encoder_manifest, "recount_images")
    requireFact(offer.caps.vision && images.length, "need_visual_evidence")
    requireFact(profile.media === state.observation.media, "media_route_mismatch")
    requireFact(profile.media !== "native" || dialect === "anthropic", "unsupported_native")
    requireFact(!Object.hasOwn(offer, "features") || offer.features?.v === 1, "features_version")
    if (Object.hasOwn(offer.features ?? {}, "continuity")) {
      const feature = offer.features.continuity
      requireFact(feature?.v === 1 && feature.source === "observed" && feature.profile === profile.profile &&
        feature.lane === "ordered_stills_tools" && feature.dialect === dialect && Number.isSafeInteger(feature.max_images)
        && count <= feature.max_images, "feature_not_qualified")
    }
    requireFact(count <= profile.max_images && imageTokens <= Math.floor(window / 4), "image_budget")
    requireFact(profile.output >= 16384, "visual_reserve")
  }
  requireFact(imageTokens < profile.input_limit && profile.input_limit <= window - profile.output && profile.output <= output, "context_budget")
  requireFact(profile.input_limit <= job.budget.tokens - state.tokens - profile.output, "token_budget")
  return { alias: profile.alias, dialect, reasoning_effort: profile.requested, expected_effort: profile.effective,
    max_tokens: profile.output, max_input_tokens: profile.input_limit, profile: profile.profile, images,
    feedback: state.feedback.map((row) => row.evidence), observation: state.observation?.evidence ?? null, group: state.observation?.group ?? null }
}

// These are recorded, normalized receipts. No live transport or inference options.
export function receiptCost(packet, call, receipt) {
  const profile = packet.profiles.find((p) => p.profile === call.profile)
  requireFact(receipt.request_id === call.request_id, "wrong_request")
  requireFact(isDeepStrictEqual(receipt.served, profile.identity), "wrong_identity")
  requireFact(receipt.revision === profile.rev && receipt.lease_state === (profile.lease ? "ok" : "none"), "placement_changed")
  requireFact(!receipt.fallback_used, "fallback")
  requireFact(receipt.effective === profile.effective && receipt.adjustments_ok, "settings_changed")
  requireFact(receipt.finish === "stop", "unfinished_response")
  const media = call.images.reduce((sum, view) => sum + view.tokens, packet.job.history_image_tokens)
  requireFact(packet.policy.version === c1 ? receipt.input_tokens > media : receipt.input_tokens >= media, "media_accounting")
  requireFact(receipt.input_tokens <= call.max_input_tokens && receipt.output_tokens <= call.max_tokens, "reservation_exceeded")
  return receipt.input_tokens + receipt.output_tokens
}
