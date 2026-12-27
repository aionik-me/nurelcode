// Slash commands that take a word, such as /thinking expand. A group is { command, category, words:
// [{ word, title, description, run }] }: a new word is one row in its group, a new command one group.
// Each word is offered in the slash list under its full form (/thinking expand), where picking it
// runs it, and is taken when typed in the chat, from a beginning only it has too (/thinking e). The
// bare command is not a group's: /thinking alone stays the runtime's toggle. A text of more than one
// line is a message, not a command, wherever its line break is.

/** The palette items for every word of groups, as rt.commands takes them (src/engine/v1/tui.js commandLayer). */
export function wordCommands(groups) {
  return groups.flatMap((group) => group.words.map((item) => ({ id: `nurel.${group.command}.${item.word}`, title: item.title, description: item.description,
    category: group.category, slash: `${group.command} ${item.word}`, run: item.run })))
}

/**
 * What a line typed in the chat asks of groups. undefined: the line is none of theirs (another
 * command, the bare command, or more than one line). { command, word, run }: the word it names, in
 * full or by a beginning no other word of the command shares. { command, refused }: the command with
 * something else after it, refused in words that name what it takes.
 */
export function typedWord(groups, text) {
  // A line break is checked for first, and no two parts of the pattern can share a run of spaces: a
  // long paste is read once.
  const typed = /[\r\n]/.test(text) ? undefined : /^\/(\S+)[ \t]+(\S.*)$/.exec(text.trim())
  const group = typed && groups.find((item) => item.command === typed[1])
  if (!group) return
  const asked = typed[2].toLowerCase()
  const starting = group.words.filter((item) => item.word.startsWith(asked))
  const found = group.words.find((item) => item.word === asked) ?? (starting.length === 1 ? starting[0] : undefined)
  if (found) return { command: group.command, word: found.word, run: found.run }
  const forms = group.words.map((item) => `/${group.command} ${item.word}`)
  const use = `Use ${forms.length > 1 ? `${forms.slice(0, -1).join(", ")} or ${forms.at(-1)}` : forms[0]}.`
  const given = typed[2].slice(0, 40)
  return { command: group.command, refused: starting.length ? `"${given}" starts ${starting.map((item) => item.word).join(" and ")}. ${use}` : `"${given}" is not a /${group.command} word. ${use}` }
}
