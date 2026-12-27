// QR version 5-L, byte mode, mask 0. Local IPv4 invites fit in one RS block.
export function inviteQR(url) {
  const bytes = Buffer.from(url)
  if (bytes.length > 106) throw new RangeError("Invitation exceeds QR capacity")
  const data = [0x40 | bytes.length >> 4]
  bytes.forEach((byte, i) => data.push(((bytes[i - 1] ?? bytes.length) & 15) << 4 | byte >> 4))
  data.push((bytes.at(-1) & 15) << 4)
  const padding = data.length
  while (data.length < 108) data.push((data.length - padding) % 2 ? 17 : 236)
  const block = data.concat(parity(data))
  const grid = Array.from({ length: 37 }, () => Array(37).fill(null))
  function pattern(cx, cy, radius, white) {
    for (let y = -radius; y <= radius; y++) {
      for (let x = -radius; x <= radius; x++) {
        if (grid[cy + y]?.[cx + x] === null) grid[cy + y][cx + x] = !white.includes(Math.max(Math.abs(x), Math.abs(y)))
      }
    }
  }
  pattern(3, 3, 4, [2, 4])
  pattern(33, 3, 4, [2, 4])
  pattern(3, 33, 4, [2, 4])
  pattern(30, 30, 2, [1])
  for (let i = 8; i < 29; i++) grid[i][6] = grid[6][i] = i % 2 === 0
  const format = (i) => Boolean(0x77c4 & (1 << i))
  for (let i = 0; i < 8; i++) {
    grid[i < 6 ? i : i + 1][8] = grid[8][36 - i] = format(i)
  }
  for (let i = 8; i < 15; i++) grid[8][i === 8 ? 7 : 14 - i] = grid[22 + i][8] = format(i)
  grid[29][8] = true
  let bit = 0
  for (let right = 36; right > 0; right -= 2) {
    if (right === 6) right--
    for (let row = 0; row < 37; row++) {
      const y = (right + 1) & 2 ? row : 36 - row
      for (const x of [right, right - 1]) {
        if (grid[y][x] !== null) continue
        grid[y][x] = Boolean(block[bit >> 3] & (128 >> (bit % 8))) !== ((x + y) % 2 === 0)
        bit++
      }
    }
  }
  // Four white modules on each edge. Two square modules per terminal cell.
  const dark = (x, y) => Number(grid[y - 4]?.[x - 4] ?? false)
  return Array.from({ length: 23 }, (_, row) => Array.from({ length: 45 }, (_, x) =>
    " ▀▄█"[dark(x, row * 2) + 2 * dark(x, row * 2 + 1)]).join("")).join("\n")
}

function parity(data) {
  function multiply(a, b) {
    let product = 0
    while (b) {
      if (b & 1) product ^= a
      a = (a << 1) ^ (a & 128 ? 0x11d : 0)
      b >>= 1
    }
    return product
  }
  let generator = [1]
  let root = 1
  for (let i = 0; i < 26; i++) {
    generator = [...generator, 0].map((value, j) => value ^ multiply(generator[j - 1] ?? 0, root))
    root = multiply(root, 2)
  }
  const buffer = data.concat(Array(26).fill(0))
  data.forEach((_, i) => {
    const lead = buffer[i]
    generator.forEach((value, j) => { buffer[i + j] ^= multiply(value, lead) })
  })
  return buffer.slice(-26)
}
