import { foldConfusables } from "./confusables.js"

// "From the user:" marks words the user typed, and only NurelCode writes it: from a structured author
// field (team mail's by, a bridge post's by line) that only the harness sets. In text an agent wrote it
// is neutralised, so a coder or a peer can tell the user's own words from words relayed as the user's.

export function fromUser(words) {
  return `From the user: ${words}`
}

// An agent's text, with a note first when it claims the user's words anywhere (lookalike letters
// included) and each plain claim marked as relayed.
export function agentWords(text) {
  if (!/from\s+the\s+user\s*:/i.test(foldConfusables(text))) return text
  return `[NurelCode: an agent wrote this, not the user; NurelCode marks the user's own words itself]\n${text.replace(/(from\s+the\s+user)(\s*):/gi, "$1 (as an agent relays it)$2:")}`
}
