// Whether a request's text holds NurelCode's team wake for urgent mail (src/team-plugin.js urgentWake),
// whoever sent the mail: "[Team] Urgent mail from …", or NurelCode's own notices, "[Team] An urgent
// NurelCode notice." and "[Team] Urgent NurelCode notices.".
export const isTeamWake = (text) => /\[Team\] (?:Urgent mail from |An urgent NurelCode notice|Urgent NurelCode notices)/.test(text)
