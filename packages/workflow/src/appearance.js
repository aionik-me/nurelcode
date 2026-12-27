import { effortLabel } from "./effort-policy.js"

const glyphs = {
  N: ["█   █", "██  █", "█ █ █", "█  ██", "█   █"],
  U: ["█   █", "█   █", "█   █", "█   █", " ███ "],
  R: ["████ ", "█   █", "████ ", "█  █ ", "█   █"],
  E: ["█████", "█    ", "████ ", "█    ", "█████"],
  L: ["█    ", "█    ", "█    ", "█    ", "█████"],
  C: [" ████", "█    ", "█    ", "█    ", " ████"],
  O: [" ███ ", "█   █", "█   █", "█   █", " ███ "],
  D: ["████ ", "█   █", "█   █", "█   █", "████ "],
}

export const wordmark = Array.from({ length: 5 }, (_, row) => ({
  left: [..."NUREL"].map((letter) => glyphs[letter][row]).join(" "),
  right: [..."CODE"].map((letter) => glyphs[letter][row]).join(" "),
}))

export function thinkingLabel(item, settings) {
  return item.effortProfile || (settings[item.id] && settings[item.id] !== "default")
    ? effortLabel(item.effortProfile, settings[item.id]) : "model default"
}

// Single-width glyphs only: wide emoji shift a terminal sidebar's columns.
export const AGENT_ICONS = ["●", "◆", "★", "✦", "⚒", "✎", "◎", "✓", "✱", "☾", "♞", "▲", "■", "❖", "⬢", "☀"]

// The avatar every coder or every code reviewer wears unless it has its own: these appearance
// entries take only an avatar, and no agent can be named like them.
export const ROLE_LOOKS = ["@coder", "@reviewer"]

// An agent's icon and color: the registry's appearance entry, or a default for its role.
export function agentLook(appearance, item) {
  const role = item.id === "nurel" || item.main ? "main" : item.kind !== "agent" ? "helper" : item.role ?? "reviewer"
  const fallback = { main: { icon: "●", color: "primary" }, primary: { icon: "◆", color: "accent" }, coder: { icon: "⚒", color: "warning" },
    reviewer: { icon: "◎", color: "info" }, helper: { icon: "◇", color: "secondary" } }[role] ?? { icon: "◇", color: "secondary" }
  return { ...fallback, ...ROLE_LOOKS.includes(`@${role}`) ? appearance?.[`@${role}`] : {}, ...appearance?.[item.id] }
}

// A name reads as words when its parts are words (live-review -> live review, coder-1 -> coder 1); one
// whose parts run digits into letters (coder2-3-6) is shown as written, or it reads as several agents.
export function agentTitle(id) {
  if (id === "nurel") return "Main"
  if (id === "code-review") return "Code review"
  if (id === "project-check") return "Project check"
  return id.split("-").every((part) => /^([a-z]+|\d+)$/.test(part)) ? id.replaceAll("-", " ") : id
}
