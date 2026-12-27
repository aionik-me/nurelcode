// `text` matched literally inside a regular expression: a name read from a file or a setting must
// never be read as a pattern (Node.js 22 has no RegExp.escape). test/lint.js refuses a new RegExp
// that interpolates anything else that is not a constant.
export function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}
