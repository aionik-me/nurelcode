// The caller supplies one completed, public reply from the root assistant.
// Select whole sentences. Removing a path or trimming a clause can invert an answer.
const handoff = "Please check the details in the chat."
const limit = 240
const outcome = /\b(?:updated|created|found|added|removed|saved|complete|verified|passed|changed|works|working|succeeded|recommend)\b/i
const delivery = /\b(?:ready|restored|resolved|fixed|published|deployed|merged|shipped|released|installed|completed|finished|repaired|available|live)\b/i
const detail = /\b(?:assertions?|checks?|tests?|suites?|milliseconds?|seconds?|files?|lines?|modules?|dependencies|commits?|snapshots?|build steps?)\b/i
const caution = /\b(?:no|not|never|without|cannot|unable|but|however|except|unless|until|only|although|still|pending|awaits?|awaiting|waiting|missing|offline|unsafe|deferred|rejected|unreleased|undone|skipped|untested|unverified|incomplete|partial|blocked|blocker|declined|crashed|crashes|broke|unusable|fails?|failed|failing|failures?|errors?|regressions?|warning|risk|caution|denied|cancelled|canceled|stopped|delayed|paused|broken|outstanding|unresolved|unsuccessful|unconfirmed|inaccessible|untouched|unchanged|needs?|requires?|approval|permission|decision|caveat|remaining|unavailable|must|might|may|before|instead|reverted)\b|n['’]t\b/i
const privateData = /\b(?:passwords?|passcodes?|passphrases?|credentials?|secrets?|bearer|authorization|(?:api|private|access|signing)[ _-]?key|(?:auth|access|refresh|session|api)[ _-]?token|token\b|otp\b|pin\b|(?:recovery|seed) phrase|(?:verification|recovery|security|access|one.time) code|(?:nk|sk)[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AKIA[A-Z0-9]{12})|\b\d{6,}\b|@/i
const hidden = /<\/?(?:think(?:ing)?|analysis|reasoning|tool(?:_call|_result)?|system|assistant|user)\b|^[ \t]*(?:#{1,6}[ \t]*)?(?:analysis|reasoning|thinking|chain of thought|internal notes?|scratchpad|system|user|assistant|tool(?: output| result)?|developer|agent(?: \w+)?|speaker \d+)[ \t]*(?:[:：]|$)/im

// Terminal Talk requests a separate spoken opening. Screen-only technical
// details can mention sensitive topics. Only a complete, independently safe
// opening can replace the privacy notice, never excerpts from those details.
export function talkBrief(text) {
  // Terminal receipts contain the completed answer, unlike capped phone previews.
  if (typeof text !== "string") return ""
  // A friendly sign-off can make an otherwise complete answer look like
  // markup. Only ignore decorations after punctuation, never status icons.
  const plain = text.normalize("NFKC").replace(/\r\n?/g, "\n").trim()
    .replace(/([.!?。！？])[ \t]*[🙂😊😀😃😄👋🌙🌟✨]\uFE0F?(?=\s|$)/gu, "$1")
  if (hidden.test(plain)) return ""
  // Some models start the written section on the very next line. Keep
  // ordinary wrapped prose together, including a qualifying second line.
  const boundary = plain.search(/\n[ \t]*(?:\n|#{1,6}[ \t]|[-+*][ \t]|\||`{3}|~{3}|\*\*[^\n*]+\*\*[ \t]*(?:\n|$))/)
  const first = boundary < 0 ? plain : plain.slice(0, boundary)
  // A public answer can discuss reasoning in the screen-only section.
  // Never include that section in a fallback spoken excerpt.
  const sensitive = /\b(?:let['’]s think step by step|my internal reasoning|chain of thought)\b/i
  if (sensitive.test(first)) return ""
  const fallback = () => sensitive.test(plain) ? handoff : spokenBrief(plain)
  if (first.length > 512) return fallback()
  const lead = first.replace(/\*\*([^*\n]+)\*\*/g, "$1").replace(/[:;]\s+/g, ", ").replace(/\s+/g, " ")
    .replace(/\b(no) (?:secrets|credentials|passwords|tokens|api keys)(?= (?:were )?(?:leaked|exposed|found|shared|printed|logged)\b)/gi, "$1 sensitive data")
  // Judge the model's complete spoken paragraph on its own. A path or a
  // negation in screen-only context is common even in a casual conversation.
  if (!/[.!?。！？]$/.test(lead) || !speakable(lead) || spokenBrief(lead) !== lead) return fallback()
  if (boundary < 0) return lead
  // A passing test tally often contains the words "failed" or "errors".
  // Exempt only explicit zero counts, never a positive count or a later failure.
  const details = plain.slice(boundary).replace(/(?:^|[\s|,(])(?:(?:0|zero) (?:failures?|errors?|failed)|no (?:failures|errors))(?=[.,;|)\s]|$)/gi, " ")
  // Check unqualified success claims against the rest of the answer.
  // A troubleshooting guide can mention failures without reporting one.
  const problem = /\b(?:blocked|failed|failing|broken|unsafe|denied|unavailable|incomplete|unverified|pending|awaiting|not ready)\b/i
  if (problem.test(lead)) return lead
  const claimsSuccess = delivery.test(lead) || /\b(?:done|verified|passed|succeeded|works|successful|complete|all clear)\b/i.test(lead)
  const conflict = /\b(?:failures?|errors?|crashed|cancelled|reverted|rejected|unresolved|untested|unreleased|missing|outstanding|not (?:released|working|deployed|done|fixed|approved|sent))\b|(?:\b(?:did not|has not|never|unable to|cannot)|n['’]t) (?:pass|work|finish|verify|complete|deploy|ship|start|publish|release|merge|install|run)|[✕✖✗✘❌❎⚠⛔🚫🔴]/iu
  if (claimsSuccess && (problem.test(details) || conflict.test(details))
    || !/[?？]/.test(lead) && /\b(?:needs? your approval|awaiting (?:your )?(?:approval|decision)|please confirm)\b|[?？]/i.test(details)) {
    const summary = fallback()
    return summary === lead ? handoff : summary
  }
  return lead
}

export function spokenBrief(text) {
  const answer = spokenReply(text, true)
  if (!answer || answer.length <= 160 && answer.split(/\s+/).length <= 26
    && answer.split(/(?<=[.!?。！？])\s+/).length <= 2) return answer
  return handoff
}

export function spokenReply(text, brief = false) {
  if (typeof text !== "string" || !/[\p{L}\p{N}]/u.test(text)) return ""
  // A gateway preview may end exactly at its 24,000-character cap.
  if (text.length >= 24000) return handoff
  const plain = text.normalize("NFKC").replace(/\r\n?/g, "\n").replace(/\*\*([^*\n]+)\*\*/g, "$1")
  if (hidden.test(plain) || /\b(?:let['’]s think step by step|my internal reasoning|chain of thought)\b/i.test(plain)) return ""
  if (privateData.test(plain.replace(/\s+/g, " "))) return "Please review the written reply in private."
  if (/[\u0000-\u0008\u000b-\u001f\u007f\p{Cf}]|\.{3}|\btruncated\b/iu.test(plain)) return handoff

  // A status icon can carry the only negative result in an otherwise positive report.
  const flagged = /[✕✖✗✘❌❎⚠⛔🚫🔴]/u.test(plain)
  if (brief) {
    // Inspect the whole answer for private content first. Screen-only math,
    // tables and code should not by themselves veto a clean spoken opening.
    const [first, ...rest] = plain.trim().split(/\n\s*\n/)
    const lead = first.replace(/;\s+/g, ", ").replace(/\s+/g, " ")
    const details = rest.join(" ")
    const conflict = /\b(?:never|cannot|unable|denied|failed|failure|error|unsafe|crashed|unverified|incomplete|unavailable|reverted|cancelled|broken|unresolved|rejected|unreleased|untested|did not|has not|not (?:yet|ready|live|deployed|released|working|available|done|safe|completed?|fixed|verified|tested|approved|published|sent|installed|finished))\b|n['’]t\b/i
    const decision = /\b(?:approval|permission|pending|requires?|awaiting|waiting|block(?:ed|er)|missing|outstanding|decision|needs?)\b/i
    if ((!flagged || /\b(?:blocked|failed|unavailable|broken|denied|unsafe)\b/i.test(lead))
      && speakable(lead) && /[.!?。！？]$/.test(lead)
      && !conflict.test(details) && (!decision.test(details) || caution.test(lead) || /[?？]/.test(lead))
      && (!/[?？]/.test(details) || /[?？]/.test(lead)) && spokenReply(lead) === lead) return lead
  }
  if (flagged) return handoff
  const sentences = []
  let fence
  let omitted = false
  const lines = plain.replace(/([.!?。！？])[ \t]+(?=!?\[|https?:\/\/|www\.)/gi, "$1\n").split("\n")
  for (const line of lines) {
    const mark = line.trim().match(/^(`{3,}|~{3,})/)
    if (fence) {
      if (/\b(?:failed|error|failure|fatal|blocked|warning|denied)\b/i.test(line)) return handoff
      if (mark?.[1].startsWith(fence) && line.trim() === mark[1]) fence = undefined
      continue
    }
    if (mark) {
      if (sentences.length && !/[.!?。！？]$/.test(sentences.at(-1))) return handoff
      fence = mark[1]
      omitted = true
      continue
    }
    if (!line.trim()) continue
    if (/^\s*>|^(?: {4,}|\t)\S|^\s*(?:\$ |@@ |diff --|\d{4}-\d\d-\d\d|traceback\b|stdout\b|stderr\b|exit code\b|\[?(?:info|debug|warn|error|fatal)\b)/i.test(line)) return handoff
    const prose = line.trim().replace(/^(?:#{1,6}|[-+*]|\d+[.)])\s+/, "")
      .replace(/(^|\s)([*_])([^*_\n]+)\2(?=\s|[.,!?]|$)/g, "$1$3")
      .replace(/^(?:summary|result|outcome|answer|next step|question)\s*:\s*/i, "")
      .replace(/^(?:tests?|checks?)\s*:\s*(\d+)\s*(?:of|\/)\s*(\d+) passed\.?$/i, "$1 of $2 tests passed.")
      .replace(/\b(\d+)\/(\d+) (tests?|checks?)\b/gi, "$1 of $2 $3")
      .replace(/^(warning|blocked|decision|caveat|blocker):\s+/i, "$1. ")
      .replace(/\s+/g, " ").trim()
    if (!prose || /^(?:summary|result|outcome|answer|next steps?|details|changes|tests|verification)$/i.test(prose)) continue

    // Opaque blocks never contribute words. In particular don't speak a link's label,
    // the contents of an inline code span, or one side of a code-dependent warning.
    if (!speakable(prose)) {
      if (sentences.length && !/[.!?。！？]$/.test(sentences.at(-1))) return handoff
      if (caution.test(prose) || /[?？]/.test(prose) || /[:：]/.test(prose) && !/https?:/i.test(prose)) return handoff
      omitted = true
      continue
    }
    const parts = prose.split(/(?<=[.!?。！？])\s+/)
    for (const [index, part] of parts.entries()) {
      if (!/[\p{L}\p{N}]/u.test(part)) continue
      if (/^(?:sure|of course|here you go|done|certainly)[.!]?$/i.test(part) && (parts.length > 1 || plain.includes("\n"))) continue
      // Keep a soft wrap inside the same sentence, especially "did not\nship".
      const previous = sentences.at(-1)
      if (!index && previous && !/[.!?。！？]$/.test(previous) && !/^\s*(?:#{1,6}|[-+*]|\d+[.)])\s+/.test(line)) {
        sentences[sentences.length - 1] += " " + part
        continue
      }
      sentences.push(part)
    }
  }
  if (fence || !sentences.length || sentences.length > 40) return handoff
  const complete = sentences.map(s => /[.!?。！？]$/.test(s) ? s : s + ".")
  if (complete.some(s => /\b(?:did not|has not|have not|will not|cannot|but|without|unless|until|except|yet to|waiting for|blocked by)\.$|n['’]t\.$/i.test(s))) return handoff
  // Prefer the actual outcome over a later list of checks or timing details.
  // Keep all caveats and decisions, even when they concern the checks themselves.
  const required = complete.filter(s => caution.test(s) || /[?？]$/.test(s))
  const results = complete.filter(s => (outcome.test(s) || delivery.test(s)) && !required.includes(s))
  const result = results.findLast(s => delivery.test(s) && !detail.test(s))
    ?? results.findLast(s => !detail.test(s)) ?? results.at(-1)
  const short = complete.join(" ")
  const concise = sentences.length <= 2 || !result && !required.length && sentences.length === 3
  if (short.length <= limit && concise && (!omitted || result || required.length)) return short

  // Never turn mixed results into an unconditional success. A decision and its
  // prerequisites stay together or the listener gets the written reply instead.
  const selected = complete.filter(s => required.includes(s) || s === result)
  const answer = selected.join(" ")
  if (selected.length < sentences.length && /\b(?:which one|which option|these|those|the above)\b/i.test(answer)) return handoff
  if (!answer || answer.length > limit || selected.length > 3 || /^(?:but|however|unless|except|instead|that|this|it|they)\b/i.test(answer)) return handoff
  return answer
}

function speakable(text) {
  if (!/^[\p{L}\p{M}\p{N} .,¡!¿?'’%—–。！？、，-]+$/u.test(text)) return false
  if (/\w\.\p{L}|\d+\.\d+\.\d+|\b[a-f\d]{8,}\b|[a-z\d-]{24,}|--/iu.test(text)) return false
  if (/(?:^|\s)-[a-z]{1,5}\b/i.test(text)) return false
  if (/^[\p{Lu}][\p{L}'’-]*\s+[—–]\s+[\p{Lu}]/u.test(text)) return false
  if (/^(?:const|function|import|export|return|def|class|echo|sudo|ssh|ls|cat|chmod|rm|grep|npm|pnpm|npx|yarn|git|curl|docker|pip|python3?|node|bash)\s/i.test(text)) return false
  return !/\b(?:npm|pnpm|npx|git|curl|sudo|docker)\s+[a-z-]+\b/i.test(text)
}
