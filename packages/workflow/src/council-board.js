// The council board's turn order as pure functions over a small state, shared by the engine
// and the tests. Members take turns in an order that rotates each cycle; a post may ask one
// member to answer next; a cycle with no new point, or the post limit, ends the discussion.
export function startBoard(names) {
  return { cycle: 1, order: [...names], index: 0, spoke: false, posts: Object.fromEntries(names.map((name) => [name, 0])), bonus: 0, ask: null, out: [] }
}

export function nextTurn(board, limit) {
  const quota = limit + board.bonus
  const active = board.order.filter((name) => !board.out.includes(name))
  const open = (name) => active.includes(name) && board.posts[name] < quota
  if (!active.length) return { board, done: "no member is available" }
  if (!active.some(open)) return { board, done: "every member reached the post limit" }
  if (board.ask && open(board.ask)) return { board, member: board.ask }
  const next = board.order.slice(board.index).find(open)
  if (next) return { board, member: next }
  if (!board.spoke) return { board, done: "a full cycle passed without a new point" }
  return nextTurn({ ...board, cycle: board.cycle + 1, order: rotate(board.order), index: 0, spoke: false }, limit)
}

// An asked member answers out of turn, so the rotation continues where it was.
export function recordPost(board, member, post) {
  const asked = board.ask === member
  return { ...board, posts: { ...board.posts, [member]: (board.posts[member] ?? 0) + 1 }, spoke: board.spoke || !post.pass,
    index: asked ? board.index : Math.max(board.index, board.order.indexOf(member) + 1),
    ask: post.ask && post.ask !== member ? post.ask : null }
}

// An investigation result gives every member one more post, starting a fresh cycle. The order
// is not rotated again: the board is already rotated for the cycle that just ended, so the member who
// spoke last does not open the extra cycle.
export function reopen(board) {
  return { ...board, bonus: board.bonus + 1, cycle: board.cycle + 1, index: 0, spoke: false, ask: null }
}

export function removeMember(board, member) {
  return { ...board, out: [...new Set([...board.out, member])], ask: board.ask === member ? null : board.ask }
}

// What a member reads: the given posts, by letter. Names never reach members. self names the
// reader, whose own posts are marked "you" when the whole board is sent again.
export function boardText(posts, letters, self) {
  return posts.map((post) => {
    const who = post.member ? `${letters[post.member]}${post.member === self ? " (you)" : ""}` : post.kind === "investigation" ? "Investigation" : "Main"
    if (post.pass) return `${who} passes.`
    return [
      `${who}${post.verdict ? ` (${post.verdict})` : ""}: ${post.text}`,
      ...(post.points ?? []).map((point) => `- ${point}`),
      ...(post.evidence ?? []).map((item) => `  evidence: ${item}`),
      ...post.askLetter ? [`  asks ${post.askLetter} to answer next`] : [],
      ...post.request ? [`  requests an investigation: ${post.request.question}`] : [],
    ].join("\n")
  }).join("\n\n")
}

// A member's label on the board: A to Z, then AA, AB and on, like spreadsheet columns, so any
// number of members gets a distinct label.
export function memberLabel(index) {
  const letter = String.fromCharCode(65 + (index % 26))
  return index < 26 ? letter : `${memberLabel(Math.floor(index / 26) - 1)}${letter}`
}

function rotate(order) {
  return [...order.slice(1), order[0]]
}
