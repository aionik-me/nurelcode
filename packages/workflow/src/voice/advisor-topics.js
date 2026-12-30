// Keep a longer local notebook than the prompt. Always include the current
// thread, then favor a named return to a subject over unrelated recent turns.
export function topicContext(topics, scope, speech) {
  const scoped = topics?.filter(topic => topic.scope === scope) ?? []
  const words = [...new Set(speech.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu))]
  const ranked = scoped.map((topic, index) => {
    const title = topic.title.toLowerCase()
    const brief = topic.brief.toLowerCase()
    const score = index === 0 ? Infinity : words.reduce((sum, word) => sum + (title.includes(word) ? 3 : brief.includes(word) ? 1 : 0), 0)
    return { topic, score }
  })
  return ranked.sort((a, b) => b.score - a.score).slice(0, 8).map(({ topic }) => ({
    id: topic.id, title: topic.title, brief: topic.brief, recentSpeech: topic.evidence, webFinding: topic.web?.answer || topic.web?.quote, webSource: topic.web?.source.url,
  }))
}

export function visibleTopics(state) {
  return state.mode === "auto" ? state.topics : state.topics.filter(topic => topic.scope === state.mode)
}

export function meetingBrief(state) {
  const notes = visibleTopics(state).map(topic => [topic.title, topic.brief, topic.web?.answer || topic.web?.quote, topic.web?.source.url].filter(Boolean).join("\n"))
  return [...new Set(notes)].join("\n\n")
}

// Apply only the subjects mentioned in this turn. A silent update can close
// a question without erasing either the last reply or another topic's notes.
export function recordAdvice(state, result, speech) {
  const at = Date.now()
  const scope = result.scope ?? "conversation"
  const notes = state.notes[scope]
  const updates = result.topics ?? (result.brief ? [{ title: "Discussion", brief: result.brief }] : [])
  let current
  for (const update of updates) {
    const existing = state.topics.find(item => item.scope === scope && item.id === update.id)
      ?? state.topics.find(item => item.scope === scope && item.title.toLowerCase() === update.title.toLowerCase())
    const revisions = existing?.revisions ?? []
    current = {
      id: existing?.id ?? ++state.topicSerial, scope, title: existing?.title ?? update.title, brief: update.brief,
      evidence: update.evidence ? [...new Set([update.evidence, ...existing?.evidence ?? []])].slice(0, 3) : existing?.evidence,
      web: existing?.web, at,
      revisions: existing && existing.brief !== update.brief
        ? [{ at: existing.at, brief: existing.brief }, ...revisions.slice(0, 11)] : revisions,
    }
    state.topics = [current, ...state.topics.filter(item => item !== existing).slice(0, 39)]
  }
  state.scope = scope
  state.brief = current?.brief ?? notes?.previousBrief ?? ""
  state.notes[scope] = { lastRemark: speech.at(-1), previousBrief: state.brief, previousSuggestion: result.say || notes?.previousSuggestion || "" }
  state.latestNote = result.say ? undefined : current
  if (!result.say) return
  const item = { scope, search: result.search, title: current?.title, topic: current?.id, say: result.say, source: result.source, excerpt: result.excerpt,
    heard: speech.join(" "), at, id: ++state.serial }
  state.say = item.say
  state.history = [...state.history.slice(-39), item]
}
