// The folders no tool output may land in: git's and NurelCode's own.
const RESERVED = [".git", ".nurel"]

// Whether one path segment names one of `names` (.git and .nurel by default) as the file system may
// read it: macOS and Windows volumes ignore case and Unicode form by default, so .GIT/x and .Nurel/x
// land in .git and .nurel there. Folded on every volume: no project needs a .GIT beside its .git.
export function reservedName(segment, names = RESERVED) {
  const folded = String(segment).normalize("NFC").toLowerCase()
  return names.some((name) => name.normalize("NFC").toLowerCase() === folded)
}
