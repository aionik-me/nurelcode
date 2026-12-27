import { agentLook } from "../appearance.js"
import { DEFAULT_COUNCIL } from "../council-defaults.js"
import { roleAvatar } from "./avatars.js"
import { memberLook } from "./council-model.js"

// The team a first launch introduces (src/ui/welcome.jsx) before anything is set up, in the order
// they work: who talks with the user, who builds, who checks and who advises. The image helpers are
// not on a new team: images go to main's model when it takes images, and Manage agents adds a helper.
// Each is drawn as the app draws it at work (its role's avatar, icon and color, and the default
// council's own looks) and moves as it does at work.
const role = (item, fields) => ({ ...fields, pack: roleAvatar(item), ...agentLook({}, item) })
// The council a new setup starts with, however many members it has and whatever they are called:
// advisors apart from the team, each in its own council look, deliberating.
const council = DEFAULT_COUNCIL.map((item) => ({ title: `${item.name[0].toUpperCase()}${item.name.slice(1)}`, tag: "council",
  activity: "thinking", line: item.summary, ...memberLook(item) }))

export const WELCOME_TEAM = [
  role({ id: "nurel", main: true }, { title: "Main", tag: "coordinator", activity: "thinking", line: "Talks with you, plans the work and hands tasks to the team." }),
  role({ id: "coder", kind: "agent", role: "coder" }, { title: "Coders", tag: "build", activity: "writing", line: "Build tasks side by side, each in its own git worktree." }),
  role({ id: "reviewer", kind: "agent", role: "reviewer" }, { title: "Code reviewers", tag: "check", activity: "reviewing", line: "Read every change before it merges and send back findings." }),
  ...council,
]
