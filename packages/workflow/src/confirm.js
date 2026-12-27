/**
 * Whether the user agrees to a destructive step: always with --yes (`yes`); at a terminal, when they
 * answer y or yes to `question`; without a terminal, never, and at once, so a script is never left
 * waiting for an answer: the caller says to run it again with --yes. { agreed, asked }: asked, whether
 * there was a terminal to ask at.
 */
export async function confirmed(question, { yes = false, input = process.stdin, output = process.stdout } = {}) {
  if (yes) return { agreed: true, asked: false }
  if (!input.isTTY || !output.isTTY) return { agreed: false, asked: false }
  const { createInterface } = await import("node:readline/promises")
  const terminal = createInterface({ input, output })
  const answer = await terminal.question(`${question} [y/N] `).catch(() => "").finally(() => terminal.close())
  return { agreed: /^y(es)?$/i.test(answer.trim()), asked: true }
}

/** What a destructive step that was not confirmed says: `nothing` (such as "Nothing removed"), and how to go ahead. */
export const unconfirmed = (nothing, asked) => `${nothing}${asked ? "." : ": there is no terminal to confirm in; run it again with --yes to go ahead."}`
