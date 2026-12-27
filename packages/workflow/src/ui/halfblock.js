// Screenshots drawn in terminal cells for the screenshots gallery (src/ui/screens.jsx) and the image
// viewer (src/ui/image-view.jsx). A terminal cell is about twice as tall as wide. Quadrant blocks,
// the default, split each cell into 2×2 pixels and draw it with the Block Elements glyph and the
// two colors that fit its four pixels best: each of the 8 ways to split four pixels in two is
// tried, as chafa does. Half blocks (NURELCODE_IMAGES=halfblocks) show two pixels stacked, the
// upper half block ▀ in the top pixel's color over the bottom pixel's. Either way the picture is
// averaged down once, to the pixels its cells show. Colors are exact where the terminal says it
// shows 24-bit color (COLORTERM), otherwise the nearest of the 240 fixed colors of the 256-color
// palette (the first 16 follow the terminal's theme, so they are never used). A terminal with a
// real image protocol (Kitty graphics, iTerm2 inline images) can show the picture itself; that is
// detected conservatively.

const CUBE = [0, 95, 135, 175, 215, 255]
// The 8 ways to split a cell's four pixels in two: the pixels the glyph draws in its own color
// (bits for top left, top right, bottom left and bottom right) and the glyph. First one color (▀
// in that color over itself, as half blocks draw it), then the halves, the diagonals and each
// corner against the other three. The glyph draws the smaller part, so a font whose blocks miss
// the cell's edge by a pixel leaves that edge in the larger part's color.
const SPLITS = [[0b1111, "▀"], [0b1100, "▀"], [0b1010, "▌"], [0b1001, "▚"], [0b1000, "▘"], [0b0100, "▝"], [0b0010, "▖"], [0b0001, "▗"]]

/**
 * The size in cells a width × height picture takes in at most columns × rows cells, its aspect
 * kept (each cell two square pixels tall), never larger than the picture itself.
 */
export function fitCells(width, height, columns, rows) {
  const scale = Math.min(columns / width, rows * 2 / height, 1)
  return { columns: Math.max(1, Math.round(width * scale)), rows: Math.max(1, Math.ceil(height * scale / 2)) }
}

/**
 * An RGBA image (src/png.js decodePNG) averaged down to width × height pixels, composited over
 * `background` ([r, g, b]) where it is transparent: RGB bytes, three per pixel. A pixel no source
 * pixel falls in (a picture smaller than that) takes the one under its center.
 */
export function scaleImage(image, width, height, background = [0, 0, 0]) {
  const out = new Uint8Array(width * height * 3)
  const sums = new Float64Array(width * height * 4)
  const data = image.data
  const blend = (target, source) => {
    const alpha = data[source + 3] / 255
    sums[target] += data[source] * alpha + background[0] * (1 - alpha)
    sums[target + 1] += data[source + 1] * alpha + background[1] * (1 - alpha)
    sums[target + 2] += data[source + 2] * alpha + background[2] * (1 - alpha)
    sums[target + 3] += 1
  }
  // Each source column's target column, as an offset into sums, worked out once.
  const columns = Int32Array.from({ length: image.width }, (_, x) => Math.min(width - 1, Math.floor(x * width / image.width)) * 4)
  // Every source pixel adds to the one target pixel it falls in: each is read once, however large
  // the screenshot. Plain loops: this runs once per pixel of a full screenshot, and an opaque pixel
  // (nearly all of a screenshot's) needs no blending.
  for (let y = 0, source = 0; y < image.height; y++) {
    const row = Math.min(height - 1, Math.floor(y * height / image.height)) * width * 4
    for (let x = 0; x < image.width; x++, source += 4) {
      const target = row + columns[x]
      if (data[source + 3] !== 255) {
        blend(target, source)
        continue
      }
      sums[target] += data[source]
      sums[target + 1] += data[source + 1]
      sums[target + 2] += data[source + 2]
      sums[target + 3] += 1
    }
  }
  for (let index = 0; index < width * height; index++) {
    if (!sums[index * 4 + 3]) blend(index * 4, (Math.floor((Math.floor(index / width) + 0.5) * image.height / height) * image.width + Math.floor((index % width + 0.5) * image.width / width)) * 4)
    const count = sums[index * 4 + 3]
    out[index * 3] = Math.round(sums[index * 4] / count)
    out[index * 3 + 1] = Math.round(sums[index * 4 + 1] / count)
    out[index * 3 + 2] = Math.round(sums[index * 4 + 2] / count)
  }
  return out
}

/**
 * The picture as rows of cells fitted to columns × rows: each row a list of runs { text, fg, bg }
 * (equal neighbours merged, ready to render as spans). blocks "quadrant" draws 2×2 pixels a cell
 * in the two colors that fit them best, "half" 1×2 pixels, ▀ in the top one's color over the
 * bottom one's. truecolor keeps each color; otherwise each is the nearest fixed color of the
 * 256-color palette.
 */
export function blockRows(image, { columns, rows, truecolor = false, background = [0, 0, 0], blocks = "quadrant" }) {
  const size = fitCells(image.width, image.height, columns, rows)
  const half = blocks === "half"
  const across = half ? size.columns : size.columns * 2
  const pixels = scaleImage(image, across, size.rows * 2, background)
  const color = (rgb) => truecolor ? hex(rgb[0], rgb[1], rgb[2]) : PALETTE[nearest256(rgb[0], rgb[1], rgb[2])]
  const cell = (x, row) => {
    const top = (row * 2 * across + (half ? x : x * 2)) * 3
    const bottom = top + across * 3
    if (half) return { text: "▀", fg: color(pixels.subarray(top, top + 3)), bg: color(pixels.subarray(bottom, bottom + 3)) }
    const split = quadrantSplit(pixels, [top, top + 3, bottom, bottom + 3])
    return { text: split.glyph, fg: color(split.fg), bg: color(split.bg) }
  }
  return { columns: size.columns, rows: Array.from({ length: size.rows }, (_, row) => Array.from({ length: size.columns }, (_, x) => cell(x, row)).reduce((runs, next) => {
    const last = runs.at(-1)
    if (last && last.fg === next.fg && last.bg === next.bg) {
      last.text += next.text
      return runs
    }
    runs.push(next)
    return runs
  }, [])) }
}

// The split of a cell's four pixels (`corners`: their offsets in pixels, top left, top right,
// bottom left, bottom right) whose two mean colors are nearest them, by squared distance, and
// those colors: { glyph, fg, bg }. A cell of one color stops at the first split.
function quadrantSplit(pixels, corners) {
  const best = SPLITS.reduce((chosen, split) => {
    if (chosen.error === 0) return chosen
    const inside = (index) => (split[0] & (8 >> index)) !== 0
    const sums = corners.reduce((total, offset, index) => {
      const side = inside(index) ? 0 : 4
      total[side] += pixels[offset]
      total[side + 1] += pixels[offset + 1]
      total[side + 2] += pixels[offset + 2]
      total[side + 3] += 1
      return total
    }, [0, 0, 0, 0, 0, 0, 0, 0])
    const fg = [sums[0] / sums[3], sums[1] / sums[3], sums[2] / sums[3]]
    const bg = sums[7] ? [sums[4] / sums[7], sums[5] / sums[7], sums[6] / sums[7]] : fg
    const error = corners.reduce((total, offset, index) => {
      const mean = inside(index) ? fg : bg
      return total + (pixels[offset] - mean[0]) ** 2 + (pixels[offset + 1] - mean[1]) ** 2 + (pixels[offset + 2] - mean[2]) ** 2
    }, 0)
    return error < chosen.error ? { error, glyph: split[1], fg, bg } : chosen
  }, { error: Infinity })
  return { glyph: best.glyph, fg: best.fg.map(Math.round), bg: best.bg.map(Math.round) }
}

/**
 * The 256-color palette index (16-255) nearest to an RGB color: the closest of the 6×6×6 cube
 * and of the 24 grays, by squared distance.
 */
export function nearest256(r, g, b) {
  const level = (value) => value < 48 ? 0 : value < 115 ? 1 : Math.min(5, Math.floor((value - 35) / 40))
  const cube = [level(r), level(g), level(b)]
  const cubeColor = cube.map((index) => CUBE[index])
  const gray = Math.max(0, Math.min(23, Math.round(((r + g + b) / 3 - 8) / 10)))
  const grayValue = 8 + gray * 10
  const distance = (values) => (values[0] - r) ** 2 + (values[1] - g) ** 2 + (values[2] - b) ** 2
  return distance([grayValue, grayValue, grayValue]) < distance(cubeColor) ? 232 + gray : 16 + cube[0] * 36 + cube[1] * 6 + cube[2]
}

// "#rrggbb" of every palette index from 16 to 255 (the cube, then the grays).
export const PALETTE = Object.freeze(Object.fromEntries(Array.from({ length: 240 }, (_, offset) => {
  const index = offset + 16
  if (index >= 232) return [index, hex(8 + (index - 232) * 10, 8 + (index - 232) * 10, 8 + (index - 232) * 10)]
  const cube = index - 16
  return [index, hex(CUBE[Math.floor(cube / 36)], CUBE[Math.floor(cube / 6) % 6], CUBE[cube % 6])]
})))

function hex(r, g, b) {
  return `#${[r, g, b].map((value) => value.toString(16).padStart(2, "0")).join("")}`
}

// 24-bit color only where the terminal says so (COLORTERM, as terminals and tmux with RGB set it).
export function truecolorTerminal(env) {
  return ["truecolor", "24bit"].includes(String(env.COLORTERM ?? "").toLowerCase())
}

// The blocks a picture is drawn in (blockRows): half blocks only where NURELCODE_IMAGES=halfblocks
// asks for them, for a font whose quadrant glyphs do not line up.
export function blockMode(env) {
  return env.NURELCODE_IMAGES === "halfblocks" ? "half" : "quadrant"
}

/**
 * The real image protocol the terminal NurelCode is shown in speaks, or undefined for blocks:
 * kitty (Kitty, Ghostty) or iterm (iTerm2, WezTerm), named only by what the terminal itself sets
 * (TERM, TERM_PROGRAM, LC_TERMINAL and their own variables; TERM and LC_* reach over SSH). Never
 * inside GNU screen, and inside tmux only when tmux passes these sequences through
 * (allow-passthrough on, which the caller reads from tmux: `passthrough`), wrapped for it.
 * NURELCODE_IMAGES=blocks (or halfblocks) always draws blocks.
 */
export function imageProtocol(env, { passthrough = false } = {}) {
  if (["blocks", "halfblocks"].includes(env.NURELCODE_IMAGES) || env.STY) return undefined
  const kitty = env.TERM === "xterm-kitty" || Boolean(env.KITTY_WINDOW_ID) || env.TERM === "xterm-ghostty" || env.TERM_PROGRAM === "ghostty" || Boolean(env.GHOSTTY_RESOURCES_DIR)
  const iterm = env.TERM_PROGRAM === "iTerm.app" || env.LC_TERMINAL === "iTerm2" || env.TERM_PROGRAM === "WezTerm" || Boolean(env.WEZTERM_EXECUTABLE)
  const protocol = kitty ? "kitty" : iterm ? "iterm" : undefined
  if (!protocol) return undefined
  if (env.TMUX) return passthrough ? { protocol, tmux: true } : undefined
  return { protocol, tmux: false }
}

/**
 * The bytes that draw a PNG at a cell (column x, row y, from 0) over columns × rows cells and put
 * the cursor back: Kitty's graphics protocol (sent in 4096-byte chunks, image `id`, replacing any
 * earlier image of that id, no reply asked for) or iTerm2's inline image. Inside tmux each
 * sequence goes through tmux's passthrough wrapper.
 */
export function imageSequence(png, { protocol, tmux }, { x, y, columns, rows, id = 7301 }) {
  const data = Buffer.from(png).toString("base64")
  const move = `\x1b7\x1b[${y + 1};${x + 1}H`
  const wrap = (sequence) => tmux ? `\x1bPtmux;${sequence.replaceAll("\x1b", "\x1b\x1b")}\x1b\\` : sequence
  if (protocol === "iterm") return `${move}${wrap(`\x1b]1337;File=inline=1;size=${png.length};width=${columns};height=${rows};preserveAspectRatio=1:${data}\x07`)}\x1b8`
  const chunks = data.match(/.{1,4096}/g) ?? [""]
  return `${move}${chunks.map((chunk, index) => wrap(`\x1b_G${index ? "" : `a=T,f=100,t=d,i=${id},p=1,c=${columns},r=${rows},C=1,q=2,`}m=${index < chunks.length - 1 ? 1 : 0};${chunk}\x1b\\`)).join("")}\x1b8`
}

// What removes a drawn image: Kitty deletes it by id; iTerm2's goes when its cells are erased.
export function clearImageSequence({ protocol, tmux }, { x, y, columns, rows, id = 7301 }) {
  if (protocol === "kitty") return tmux ? `\x1bPtmux;\x1b\x1b_Ga=d,d=I,i=${id},q=2\x1b\x1b\\\x1b\\` : `\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`
  return `\x1b7${Array.from({ length: rows }, (_, row) => `\x1b[${y + row + 1};${x + 1}H\x1b[${columns}X`).join("")}\x1b8`
}
