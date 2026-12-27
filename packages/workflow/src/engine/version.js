// The major version selects a backend generation. An unreadable version uses the caller's pinned
// generation; a future major stays visible even when no implementation of it has shipped yet.
export function engineGeneration(version, fallback = 1) {
  return Number(/(?:^|\s)v?(\d+)\.\d+\.\d+\S*/.exec(version ?? "")?.[1] ?? fallback)
}
