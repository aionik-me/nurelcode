// The lengths of the coders' workflow_task_commit messages refused in the user's projects while the
// limit was 2000 characters: each refusal cost a whole model request.
export const REFUSED_LENGTHS = [2041, 2042, 2075, 2097, 2121, 2130, 2150, 2161, 2212, 2253, 2281, 2292, 2318, 2333, 2346, 2383, 2417, 2444, 2502, 2565, 2706,
  2887, 2945, 2987, 3102, 3252, 3673, 3675, 3694, 4202, 4260, 4491, 4648, 4714, 7083]

const SUBJECT = "feat(accounts): sessions survive a server restart\n\n"
const TRAILERS = "\n\nRefs: #482\nCloses: #479\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\nSigned-off-by: Nurel fixture <fixture@invalid.example>"
const SECTIONS = [
  "## Done\n\nSessions are stored in the accounts table with their expiry, so a restart no longer signs everyone out. The store reads them back on the first request of each account and drops the expired ones as it goes.",
  "## Acceptance criteria\n\n- C1 a session outlives a restart: test/session-store.test.js \"restored after restart\" passes\n- C2 an expired session is refused: test/session-store.test.js \"expired\" passes\n- C3 no plaintext token is stored: the column holds a SHA-256 digest (src/accounts/session.js:41)",
  "## Next\n\nMove the remember-me cookie onto the same store and delete the in-memory map once nothing reads it. The migration is reversible: 0007_sessions.down.sql drops the table and its index.",
]

/**
 * A coder's commit message of exactly `length` characters, shaped like the refused ones: a subject,
 * markdown sections of what is done, the criteria it covers and what comes next, repeated to fill
 * the length, then footers and trailers, which always end it.
 */
export function structuredMessage(length) {
  const room = length - SUBJECT.length - TRAILERS.length
  const body = Array.from({ length: Math.ceil(room / 150) }, (_, index) => SECTIONS[index % SECTIONS.length]).join("\n\n")
  return `${SUBJECT}${body.slice(0, room).trimEnd().padEnd(room, ".")}${TRAILERS}`
}
