import { runGit } from "./team-worktree.js"

// Who NurelCode's commits name. They stay in the local repository (NurelCode never pushes), but
// git needs an identity for every commit, rebase and first commit all the same, and where none is
// configured it guesses one from the account and host name, or refuses on a host without a domain
// name ("Author identity unknown"). The user's identity is used wherever git has one; NurelCode's
// fills in what is missing, for that one git command: nothing is ever written to the user's config.
const FALLBACK = { name: "NurelCode", email: "nurelcode@localhost" }

// The name and email commits in `directory` get from git's config (repository, global or system;
// $EMAIL counts too, as git takes it), each undefined where none is set. git's guess does not count.
export async function gitIdentity(directory) {
  const listed = await runGit(directory, ["config", "--null", "--get-regexp", "^user\\.(name|email)$"])
    .catch((error) => { if (error.code === 1) return Buffer.alloc(0); throw error })
  // Each entry is "key\nvalue" (a key without a value has no newline); the last one set wins, as in git.
  const values = Object.fromEntries(listed.toString("utf8").split("\0").filter(Boolean)
    .map((entry) => entry.includes("\n") ? [entry.slice(0, entry.indexOf("\n")), entry.slice(entry.indexOf("\n") + 1)] : [entry, ""]))
  return { name: values["user.name"] || undefined, email: values["user.email"] || process.env.EMAIL || undefined }
}

// The -c options a commit NurelCode makes in `directory` runs with: none where git has the user's
// identity, NurelCode's for what it lacks. `agent` names the coder a task's commit is for
// ("coder-2 (NurelCode)").
export async function commitIdentity(directory, agent) {
  const identity = await gitIdentity(directory)
  return [...identity.name ? [] : ["-c", `user.name=${agent ? `${agent} (${FALLBACK.name})` : FALLBACK.name}`],
    ...identity.email ? [] : ["-c", `user.email=${FALLBACK.email}`]]
}

// What an agent's own command (a git commit in Bash) gets where git has no identity for
// `directory`: NurelCode's name and email as author and committer, for what git lacks. A variable
// `env` already sets is the user's and stays.
export async function identityEnv(directory, env) {
  const identity = await gitIdentity(directory)
  const missing = { NAME: identity.name ? undefined : FALLBACK.name, EMAIL: identity.email ? undefined : FALLBACK.email }
  return Object.fromEntries(Object.entries(missing).filter(([, value]) => value)
    .flatMap(([field, value]) => ["AUTHOR", "COMMITTER"].map((role) => [`GIT_${role}_${field}`, value]))
    .filter(([key]) => env[key] === undefined))
}

// Doctor's line about the identity NurelCode's commits carry here.
export function identityHealth(identity) {
  if (identity.name && identity.email) return `Git identity: ${identity.name} <${identity.email}>; NurelCode's commits use it and stay local until you push\n`
  const commands = [identity.name ? undefined : `git config --global user.name "Your Name"`, identity.email ? undefined : "git config --global user.email you@example.com"].filter(Boolean)
  return `Git identity: ${identity.name || identity.email ? "incomplete" : "not set"}, so NurelCode's own commits use ${identity.name ?? FALLBACK.name} <${identity.email ?? FALLBACK.email}>`
    + `${identity.name ? "" : " (a coder's names the coder, as in coder-2 (NurelCode))"} and stay local until you push. Set yours with ${commands.join(" and ")}\n`
}
